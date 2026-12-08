import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { HubEnv } from '../../core/env.js';
import { rootLogger, type Logger } from '../../core/logger.js';
import { requireBearerAuth } from '../oauth/oauth.router.js';
import type { OAuthStore } from '../oauth/oauth.store.js';
import { ToolAccessError, ToolRegistryService } from './tool-registry.service.js';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-03-26'] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25';

export interface McpGatewayRouterOptions {
  oauthStore: OAuthStore;
  toolRegistry: ToolRegistryService;
  env: HubEnv;
  logger?: Logger;
}

type JsonRpcId = string | number | null;

const jsonRpcIdSchema = z.union([z.string(), z.number(), z.null()]);

const jsonRpcEnvelopeSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: jsonRpcIdSchema.optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});

const toolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.unknown()).default({}),
});

function jsonRpcError(
  res: Response,
  httpStatus: number,
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): void {
  res.status(httpStatus).json({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

function jsonRpcResult(res: Response, id: JsonRpcId, result: unknown): void {
  res.status(200).json({
    jsonrpc: '2.0',
    id,
    result,
  });
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === 'string' &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

export function createMcpGatewayRouter(options: McpGatewayRouterOptions): Router {
  const router = Router();
  const logger = options.logger ?? rootLogger.child('mcp');

  router.use(
    requireBearerAuth({
      store: options.oauthStore,
      hubPublicUrl: options.env.hubPublicUrl,
    }),
  );

  router.head('/', (_req: Request, res: Response) => {
    res.status(200).end();
  });

  router.get('/', (_req: Request, res: Response) => {
    res
      .setHeader('Allow', 'POST, HEAD, DELETE')
      .status(405)
      .json({ error: 'method_not_allowed', message: 'Use POST for Streamable HTTP MCP requests' });
  });

  router.delete('/', (_req: Request, res: Response) => {
    res.status(204).end();
  });

  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      jsonRpcError(res, 400, null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object');
      return;
    }

    const parsed = jsonRpcEnvelopeSchema.safeParse(body);
    if (!parsed.success) {
      const rawId =
        'id' in body &&
        (typeof (body as { id?: unknown }).id === 'string' ||
          typeof (body as { id?: unknown }).id === 'number' ||
          (body as { id?: unknown }).id === null)
          ? ((body as { id: JsonRpcId }).id)
          : null;
      jsonRpcError(
        res,
        400,
        rawId,
        -32600,
        'Invalid Request',
        parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
      );
      return;
    }

    const { id, method, params } = parsed.data;

    // JSON-RPC 2.0 notification (no id): acknowledge with HTTP 202.
    if (id === undefined) {
      logger.debug('received MCP notification', { method, clientId: req.oauthAuth?.clientId });
      res.status(202).end();
      return;
    }

    const profileName = req.oauthAuth?.profile ?? undefined;

    if (method === 'initialize') {
      const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
      const instructions = options.toolRegistry.buildInstructions(profileName);
      logger.info('MCP initialize', {
        clientId: req.oauthAuth?.clientId,
        protocolVersion,
        profile: profileName ?? 'active',
      });
      jsonRpcResult(res, id, {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: true,
          },
        },
        serverInfo: {
          name: 'super-mcp-hub',
          version: '0.1.0',
        },
        instructions,
      });
      return;
    }

    if (method === 'ping') {
      jsonRpcResult(res, id, {});
      return;
    }

    if (method === 'tools/list') {
      const tools = await options.toolRegistry.listTools(profileName);
      jsonRpcResult(res, id, { tools });
      return;
    }

    if (method === 'tools/call') {
      const callParsed = toolCallParamsSchema.safeParse(params ?? {});
      if (!callParsed.success) {
        jsonRpcError(
          res,
          200,
          id,
          -32602,
          'Invalid params for tools/call',
          callParsed.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`),
        );
        return;
      }

      const { name, arguments: toolArgs } = callParsed.data;
      try {
        const result = await options.toolRegistry.callTool(name, toolArgs, {
          profileName,
          clientId: req.oauthAuth?.clientId,
          ip: req.ip ?? req.socket?.remoteAddress,
        });
        jsonRpcResult(res, id, result);
      } catch (error) {
        if (error instanceof ToolAccessError) {
          jsonRpcError(res, 200, id, -32602, error.message);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.error('unexpected tools/call error', { toolName: name, error: message });
        jsonRpcError(res, 200, id, -32603, 'Internal error', message);
      }
      return;
    }

    jsonRpcError(res, 200, id, -32601, `Method not found: ${method}`);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
