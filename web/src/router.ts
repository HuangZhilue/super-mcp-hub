import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';

import AuditLogsView from '@/views/AuditLogsView.vue';
import DashboardView from '@/views/DashboardView.vue';
import DiffReviewView from '@/views/DiffReviewView.vue';
import DiscoveryView from '@/views/DiscoveryView.vue';
import FrpcView from '@/views/FrpcView.vue';
import ProfilesView from '@/views/ProfilesView.vue';
import SecurityView from '@/views/SecurityView.vue';
import ToolsMatrixView from '@/views/ToolsMatrixView.vue';

/**
 * Hash history keeps the console working without any server-side rewrite rules,
 * and makes `http://127.0.0.1:3334/#/review/<token>` the canonical local review
 * link the backend already hands out.
 */
const routes: RouteRecordRaw[] = [
  { path: '/', name: 'dashboard', component: DashboardView, meta: { title: '仪表盘' } },
  { path: '/discovery', name: 'discovery', component: DiscoveryView, meta: { title: '本地资产扫描' } },
  { path: '/tools', name: 'tools', component: ToolsMatrixView, meta: { title: '暴露开关矩阵' } },
  { path: '/profiles', name: 'profiles', component: ProfilesView, meta: { title: '场景 Profile' } },
  { path: '/security', name: 'security', component: SecurityView, meta: { title: '安全策略与工作区' } },
  { path: '/frpc', name: 'frpc', component: FrpcView, meta: { title: '内置 FRPC 隧道' } },
  { path: '/logs', name: 'logs', component: AuditLogsView, meta: { title: '实时审计日志' } },
  { path: '/review/:token', name: 'review', component: DiffReviewView, meta: { title: 'Diff 审阅' } },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

router.afterEach((to) => {
  const title = typeof to.meta.title === 'string' ? to.meta.title : '管理控制台';
  document.title = `${title} · Super MCP Hub`;
});