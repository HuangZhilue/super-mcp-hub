using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using SuperMcpHub.Desktop.Models;
using Color = System.Windows.Media.Color;
using Point = System.Windows.Point;

namespace SuperMcpHub.Desktop.Behaviors;

/// <summary>
/// Drives the full web-parity audit flash suite whenever <see cref="TriggerTokenProperty"/> increments:
/// 1. 1.2s left 3px accent bar + top 1px highlight edge + horizontal gradient wash
/// 2. 920ms diagonal light sweep
/// 3. 340ms new-row slide-in (translateY -6 -> 0, opacity 0.35 -> 1) when SlideIn is true
/// 4. 900ms status icon micro-pop (scale 1 -> 1.18 -> 1)
/// 5. 900ms crisp ID color pulse (no shader blur, preserving ClearType)
/// </summary>
public static class FlashAnimation
{
    private static readonly Color DefaultIdColor = Color.FromRgb(0x2F, 0x81, 0xF7);

    public static readonly DependencyProperty TriggerTokenProperty =
        DependencyProperty.RegisterAttached(
            "TriggerToken",
            typeof(int),
            typeof(FlashAnimation),
            new PropertyMetadata(0, OnTriggerTokenChanged));

    public static readonly DependencyProperty ToneProperty =
        DependencyProperty.RegisterAttached(
            "Tone",
            typeof(FlashTone),
            typeof(FlashAnimation),
            new PropertyMetadata(FlashTone.None));

    public static readonly DependencyProperty SweepElementProperty =
        DependencyProperty.RegisterAttached(
            "SweepElement",
            typeof(FrameworkElement),
            typeof(FlashAnimation),
            new PropertyMetadata(null));

    public static readonly DependencyProperty SlideInElementProperty =
        DependencyProperty.RegisterAttached(
            "SlideInElement",
            typeof(FrameworkElement),
            typeof(FlashAnimation),
            new PropertyMetadata(null));

    public static readonly DependencyProperty SlideInProperty =
        DependencyProperty.RegisterAttached(
            "SlideIn",
            typeof(bool),
            typeof(FlashAnimation),
            new PropertyMetadata(false));

    public static readonly DependencyProperty IconElementProperty =
        DependencyProperty.RegisterAttached(
            "IconElement",
            typeof(FrameworkElement),
            typeof(FlashAnimation),
            new PropertyMetadata(null));

    public static readonly DependencyProperty IdElementProperty =
        DependencyProperty.RegisterAttached(
            "IdElement",
            typeof(TextBlock),
            typeof(FlashAnimation),
            new PropertyMetadata(null));

    public static int GetTriggerToken(DependencyObject obj) => (int)obj.GetValue(TriggerTokenProperty);
    public static void SetTriggerToken(DependencyObject obj, int value) => obj.SetValue(TriggerTokenProperty, value);

    public static FlashTone GetTone(DependencyObject obj) => (FlashTone)obj.GetValue(ToneProperty);
    public static void SetTone(DependencyObject obj, FlashTone value) => obj.SetValue(ToneProperty, value);

    public static FrameworkElement? GetSweepElement(DependencyObject obj) =>
        (FrameworkElement?)obj.GetValue(SweepElementProperty);

    public static void SetSweepElement(DependencyObject obj, FrameworkElement? value) =>
        obj.SetValue(SweepElementProperty, value);

    public static FrameworkElement? GetSlideInElement(DependencyObject obj) =>
        (FrameworkElement?)obj.GetValue(SlideInElementProperty);

    public static void SetSlideInElement(DependencyObject obj, FrameworkElement? value) =>
        obj.SetValue(SlideInElementProperty, value);

    public static bool GetSlideIn(DependencyObject obj) => (bool)obj.GetValue(SlideInProperty);
    public static void SetSlideIn(DependencyObject obj, bool value) => obj.SetValue(SlideInProperty, value);

    public static FrameworkElement? GetIconElement(DependencyObject obj) =>
        (FrameworkElement?)obj.GetValue(IconElementProperty);

    public static void SetIconElement(DependencyObject obj, FrameworkElement? value) =>
        obj.SetValue(IconElementProperty, value);

    public static TextBlock? GetIdElement(DependencyObject obj) =>
        (TextBlock?)obj.GetValue(IdElementProperty);

    public static void SetIdElement(DependencyObject obj, TextBlock? value) =>
        obj.SetValue(IdElementProperty, value);

    private static void OnTriggerTokenChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is not Border overlay) return;
        if (e.NewValue is not int token || token <= 0) return;

        var tone = GetTone(overlay);
        if (tone == FlashTone.None) return;

        var (accent, gradStart, gradMid, gradEnd, edgeColor, sweepColor) = GetPalette(tone);

        overlay.Background = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0.5),
            EndPoint = new Point(1, 0.5),
            GradientStops =
            [
                new GradientStop(gradStart, 0.0),
                new GradientStop(gradMid, 0.38),
                new GradientStop(gradEnd, 0.72),
                new GradientStop(Colors.Transparent, 1.0)
            ]
        };
        overlay.BorderBrush = new SolidColorBrush(accent);
        overlay.BorderThickness = new Thickness(3, 0, 0, 0);

        // Top 1px highlight edge (matches web inset 0 1px 0 0 var(--audit-fresh-edge)).
        var edgeInsetLeft = overlay.CornerRadius.TopLeft > 0 ? Math.Max(0, overlay.CornerRadius.TopLeft - 2) : 0;
        var edgeInsetRight = overlay.CornerRadius.TopRight > 0 ? Math.Max(0, overlay.CornerRadius.TopRight - 2) : 0;
        overlay.Child = new Border
        {
            Height = 1,
            VerticalAlignment = VerticalAlignment.Top,
            Margin = new Thickness(edgeInsetLeft, 0, edgeInsetRight, 0),
            IsHitTestVisible = false,
            Background = new SolidColorBrush(edgeColor)
        };

        // 1200ms gradient pulse matching the web console's 1.2s emphasis curve.
        var opacityAnim = new DoubleAnimationUsingKeyFrames
        {
            Duration = TimeSpan.FromMilliseconds(1200)
        };
        opacityAnim.KeyFrames.Add(new LinearDoubleKeyFrame(0.0, KeyTime.FromPercent(0.0)));
        opacityAnim.KeyFrames.Add(new EasingDoubleKeyFrame(1.0, KeyTime.FromPercent(0.12), new CubicEase { EasingMode = EasingMode.EaseOut }));
        opacityAnim.KeyFrames.Add(new LinearDoubleKeyFrame(0.88, KeyTime.FromPercent(0.42)));
        opacityAnim.KeyFrames.Add(new EasingDoubleKeyFrame(0.0, KeyTime.FromPercent(1.0), new CubicEase { EasingMode = EasingMode.EaseOut }));

        overlay.BeginAnimation(UIElement.OpacityProperty, opacityAnim, HandoffBehavior.SnapshotAndReplace);

        // 920ms diagonal light sweep.
        var sweep = GetSweepElement(overlay);
        if (sweep is Border sweepBorder)
        {
            sweepBorder.Background = new LinearGradientBrush
            {
                StartPoint = new Point(0, 0),
                EndPoint = new Point(1, 0.25),
                GradientStops =
                [
                    new GradientStop(Colors.Transparent, 0.0),
                    new GradientStop(Colors.Transparent, 0.30),
                    new GradientStop(sweepColor, 0.50),
                    new GradientStop(Colors.Transparent, 0.70),
                    new GradientStop(Colors.Transparent, 1.0)
                ]
            };

            if (sweepBorder.RenderTransform is not TranslateTransform translate || translate.IsFrozen)
            {
                translate = new TranslateTransform();
                sweepBorder.RenderTransform = translate;
            }

            var width = overlay.ActualWidth > 40 ? overlay.ActualWidth : 380;

            var xAnim = new DoubleAnimation(-width, width, TimeSpan.FromMilliseconds(920))
            {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }
            };
            var sweepOpacity = new DoubleAnimationUsingKeyFrames
            {
                Duration = TimeSpan.FromMilliseconds(920)
            };
            sweepOpacity.KeyFrames.Add(new LinearDoubleKeyFrame(0.0, KeyTime.FromPercent(0.0)));
            sweepOpacity.KeyFrames.Add(new LinearDoubleKeyFrame(1.0, KeyTime.FromPercent(0.16)));
            sweepOpacity.KeyFrames.Add(new LinearDoubleKeyFrame(0.65, KeyTime.FromPercent(0.74)));
            sweepOpacity.KeyFrames.Add(new LinearDoubleKeyFrame(0.0, KeyTime.FromPercent(1.0)));

            translate.BeginAnimation(TranslateTransform.XProperty, xAnim, HandoffBehavior.SnapshotAndReplace);
            sweepBorder.BeginAnimation(UIElement.OpacityProperty, sweepOpacity, HandoffBehavior.SnapshotAndReplace);
        }

        // 340ms new-row slide-in (audit-item-enter: opacity 0.35->1, translateY -6px->0).
        if (GetSlideIn(overlay) && GetSlideInElement(overlay) is { } slideElement)
        {
            if (slideElement.RenderTransform is not TranslateTransform slideTransform || slideTransform.IsFrozen)
            {
                slideTransform = new TranslateTransform();
                slideElement.RenderTransform = slideTransform;
            }

            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            var slideY = new DoubleAnimation(-6.0, 0.0, TimeSpan.FromMilliseconds(340))
            {
                EasingFunction = ease
            };
            var slideOpacity = new DoubleAnimation(0.35, 1.0, TimeSpan.FromMilliseconds(340))
            {
                EasingFunction = ease
            };

            slideTransform.BeginAnimation(TranslateTransform.YProperty, slideY, HandoffBehavior.SnapshotAndReplace);
            slideElement.BeginAnimation(UIElement.OpacityProperty, slideOpacity, HandoffBehavior.SnapshotAndReplace);
        }

        // 900ms status icon micro-pop (audit-fresh-icon-pop: scale 1 -> 1.18 -> 1).
        if (GetIconElement(overlay) is { } iconElement)
        {
            iconElement.RenderTransformOrigin = new Point(0.5, 0.5);
            if (iconElement.RenderTransform is not ScaleTransform scale || scale.IsFrozen)
            {
                scale = new ScaleTransform(1.0, 1.0);
                iconElement.RenderTransform = scale;
            }

            var scaleAnim = CreateIconPopKeyFrames();
            scale.BeginAnimation(ScaleTransform.ScaleXProperty, scaleAnim, HandoffBehavior.SnapshotAndReplace);
            scale.BeginAnimation(ScaleTransform.ScaleYProperty, scaleAnim.Clone(), HandoffBehavior.SnapshotAndReplace);
        }

        // 900ms crisp ID color highlight pulse (ClearType-safe replacement for text-shadow glow).
        if (GetIdElement(overlay) is { } idText)
        {
            var baseColor = DefaultIdColor;
            if (idText.Foreground is not SolidColorBrush brush || brush.IsFrozen)
            {
                if (idText.Foreground is SolidColorBrush existing)
                {
                    baseColor = existing.Color;
                }
                brush = new SolidColorBrush(baseColor);
                idText.Foreground = brush;
            }
            else
            {
                baseColor = DefaultIdColor;
            }

            var colorAnim = new ColorAnimationUsingKeyFrames
            {
                Duration = TimeSpan.FromMilliseconds(900)
            };
            colorAnim.KeyFrames.Add(new LinearColorKeyFrame(baseColor, KeyTime.FromPercent(0.0)));
            colorAnim.KeyFrames.Add(new EasingColorKeyFrame(accent, KeyTime.FromPercent(0.20), new CubicEase { EasingMode = EasingMode.EaseOut }));
            colorAnim.KeyFrames.Add(new EasingColorKeyFrame(baseColor, KeyTime.FromPercent(1.0), new CubicEase { EasingMode = EasingMode.EaseOut }));

            brush.BeginAnimation(SolidColorBrush.ColorProperty, colorAnim, HandoffBehavior.SnapshotAndReplace);
        }
    }

    private static DoubleAnimationUsingKeyFrames CreateIconPopKeyFrames()
    {
        var anim = new DoubleAnimationUsingKeyFrames
        {
            Duration = TimeSpan.FromMilliseconds(900)
        };
        anim.KeyFrames.Add(new LinearDoubleKeyFrame(1.0, KeyTime.FromPercent(0.0)));
        anim.KeyFrames.Add(new EasingDoubleKeyFrame(1.18, KeyTime.FromPercent(0.20), new CubicEase { EasingMode = EasingMode.EaseOut }));
        anim.KeyFrames.Add(new EasingDoubleKeyFrame(1.0, KeyTime.FromPercent(1.0), new CubicEase { EasingMode = EasingMode.EaseOut }));
        return anim;
    }

    private static (Color Accent, Color Start, Color Mid, Color End, Color Edge, Color Sweep) GetPalette(FlashTone tone) =>
        tone switch
        {
            FlashTone.Running => (
                Color.FromRgb(0x38, 0xBD, 0xF8),
                Color.FromArgb(0x61, 0x38, 0xBD, 0xF8),
                Color.FromArgb(0x38, 0x0E, 0xA5, 0xE9),
                Color.FromArgb(0x14, 0x2F, 0x81, 0xF7),
                Color.FromArgb(0x57, 0x38, 0xBD, 0xF8),
                Color.FromArgb(0x42, 0xBA, 0xE6, 0xFD)
            ),
            FlashTone.Warn => (
                Color.FromRgb(0xF5, 0xC5, 0x42),
                Color.FromArgb(0x5C, 0xE3, 0xB3, 0x41),
                Color.FromArgb(0x33, 0xF5, 0x9E, 0x0B),
                Color.FromArgb(0x10, 0xE3, 0xB3, 0x41),
                Color.FromArgb(0x4D, 0xE3, 0xB3, 0x41),
                Color.FromArgb(0x38, 0xFE, 0xF0, 0x8A)
            ),
            FlashTone.Fail => (
                Color.FromRgb(0xFF, 0x7B, 0x72),
                Color.FromArgb(0x66, 0xF8, 0x51, 0x49),
                Color.FromArgb(0x38, 0xFF, 0x7B, 0x72),
                Color.FromArgb(0x14, 0xF8, 0x51, 0x49),
                Color.FromArgb(0x52, 0xFF, 0x7B, 0x72),
                Color.FromArgb(0x3D, 0xFE, 0xCA, 0xCA)
            ),
            _ => (
                Color.FromRgb(0x3F, 0xB9, 0x50),
                Color.FromArgb(0x52, 0x3F, 0xB9, 0x50),
                Color.FromArgb(0x33, 0x2F, 0x81, 0xF7),
                Color.FromArgb(0x14, 0x38, 0xBD, 0xF8),
                Color.FromArgb(0x4D, 0x3F, 0xB9, 0x50),
                Color.FromArgb(0x38, 0xBB, 0xF7, 0xD0)
            )
        };
}

/// <summary>
/// Safely drives a continuous rotation animation on a mutable <see cref="RotateTransform"/> instance,
/// avoiding WPF's "Cannot animate '(0).(1)' on an immutable object instance" exception inside DataTemplates.
/// </summary>
public static class SpinAnimation
{
    public static readonly DependencyProperty IsSpinningProperty =
        DependencyProperty.RegisterAttached(
            "IsSpinning",
            typeof(bool),
            typeof(SpinAnimation),
            new PropertyMetadata(false, OnIsSpinningChanged));

    public static bool GetIsSpinning(DependencyObject obj) => (bool)obj.GetValue(IsSpinningProperty);
    public static void SetIsSpinning(DependencyObject obj, bool value) => obj.SetValue(IsSpinningProperty, value);

    private static void OnIsSpinningChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is not FrameworkElement element) return;

        element.Loaded -= OnElementLoaded;
        element.Unloaded -= OnElementUnloaded;

        if (e.NewValue is true)
        {
            element.Loaded += OnElementLoaded;
            element.Unloaded += OnElementUnloaded;
            StartSpin(element);
        }
        else
        {
            StopSpin(element);
        }
    }

    private static void OnElementLoaded(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement element && GetIsSpinning(element))
        {
            StartSpin(element);
        }
    }

    private static void OnElementUnloaded(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement element)
        {
            StopSpin(element);
        }
    }

    private static void StartSpin(UIElement element)
    {
        if (element.RenderTransform is not RotateTransform rotate || rotate.IsFrozen)
        {
            rotate = new RotateTransform(0);
            element.RenderTransform = rotate;
        }

        var anim = new DoubleAnimation(0, 360, TimeSpan.FromMilliseconds(900))
        {
            RepeatBehavior = RepeatBehavior.Forever
        };
        rotate.BeginAnimation(RotateTransform.AngleProperty, anim, HandoffBehavior.SnapshotAndReplace);
    }

    private static void StopSpin(UIElement element)
    {
        if (element.RenderTransform is RotateTransform rotate && !rotate.IsFrozen)
        {
            rotate.BeginAnimation(RotateTransform.AngleProperty, null);
            rotate.Angle = 0;
        }
    }
}

/// <summary>
/// Applies an exact per-corner rounded <see cref="StreamGeometry"/> clip to any <see cref="FrameworkElement"/>,
/// updating automatically when the element resizes or its <see cref="CornerRadiusProperty"/> changes.
/// </summary>
public static class RoundedClip
{
    public static readonly DependencyProperty CornerRadiusProperty =
        DependencyProperty.RegisterAttached(
            "CornerRadius",
            typeof(CornerRadius),
            typeof(RoundedClip),
            new PropertyMetadata(new CornerRadius(0), OnCornerRadiusChanged));

    public static CornerRadius GetCornerRadius(DependencyObject obj) => (CornerRadius)obj.GetValue(CornerRadiusProperty);
    public static void SetCornerRadius(DependencyObject obj, CornerRadius value) => obj.SetValue(CornerRadiusProperty, value);

    private static void OnCornerRadiusChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is not FrameworkElement element) return;

        element.SizeChanged -= OnElementSizeChanged;
        element.Loaded -= OnElementLoaded;
        element.SizeChanged += OnElementSizeChanged;
        element.Loaded += OnElementLoaded;

        UpdateClip(element);
    }

    private static void OnElementLoaded(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement element)
        {
            UpdateClip(element);
        }
    }

    private static void OnElementSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (sender is FrameworkElement element)
        {
            UpdateClip(element);
        }
    }

    private static void UpdateClip(FrameworkElement element)
    {
        var w = element.ActualWidth;
        var h = element.ActualHeight;
        if (w <= 0 || h <= 0)
        {
            return;
        }

        var cr = GetCornerRadius(element);
        var maxR = Math.Min(w, h) / 2.0;
        var tl = Math.Clamp(cr.TopLeft, 0, maxR);
        var tr = Math.Clamp(cr.TopRight, 0, maxR);
        var br = Math.Clamp(cr.BottomRight, 0, maxR);
        var bl = Math.Clamp(cr.BottomLeft, 0, maxR);

        if (tl == 0 && tr == 0 && br == 0 && bl == 0)
        {
            element.Clip = null;
            return;
        }

        var geo = new StreamGeometry();
        using (var ctx = geo.Open())
        {
            ctx.BeginFigure(new Point(tl, 0), isFilled: true, isClosed: true);
            ctx.LineTo(new Point(w - tr, 0), isStroked: true, isSmoothJoin: false);

            if (tr > 0)
            {
                ctx.ArcTo(new Point(w, tr), new System.Windows.Size(tr, tr), 0, false, SweepDirection.Clockwise, true, false);
            }

            ctx.LineTo(new Point(w, h - br), isStroked: true, isSmoothJoin: false);

            if (br > 0)
            {
                ctx.ArcTo(new Point(w - br, h), new System.Windows.Size(br, br), 0, false, SweepDirection.Clockwise, true, false);
            }

            ctx.LineTo(new Point(bl, h), isStroked: true, isSmoothJoin: false);

            if (bl > 0)
            {
                ctx.ArcTo(new Point(0, h - bl), new System.Windows.Size(bl, bl), 0, false, SweepDirection.Clockwise, true, false);
            }

            ctx.LineTo(new Point(0, tl), isStroked: true, isSmoothJoin: false);

            if (tl > 0)
            {
                ctx.ArcTo(new Point(tl, 0), new System.Windows.Size(tl, tl), 0, false, SweepDirection.Clockwise, true, false);
            }
        }

        geo.Freeze();
        element.Clip = geo;
    }
}
