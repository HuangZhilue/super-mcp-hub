using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using SuperMcpHub.Desktop.Services;
using SuperMcpHub.Desktop.ViewModels;
using Point = System.Windows.Point;

namespace SuperMcpHub.Desktop.Views;

public partial class FloatingWidgetWindow : Window
{
    private readonly WidgetViewModel _vm;
    private bool _dragPending;
    private bool _isDragging;
    private Point _dragStartLocal;

    public FloatingWidgetWindow(WidgetViewModel viewModel)
    {
        InitializeComponent();
        _vm = viewModel;
        DataContext = _vm;

        if (_vm.Settings.WindowLeft.HasValue && _vm.Settings.WindowTop.HasValue)
        {
            Left = _vm.Settings.WindowLeft.Value;
            Top = _vm.Settings.WindowTop.Value;
        }
        else
        {
            PositionAtBottomRight();
        }

        SourceInitialized += OnSourceInitialized;
        Loaded += OnLoaded;
        SizeChanged += OnWindowSizeChanged;
        _vm.PropertyChanged += OnViewModelPropertyChanged;
    }

    public void ResetToBottomRight()
    {
        PositionAtBottomRight();
        Win32WindowHelper.SnapAndClampToWorkArea(this, snapThreshold: 0, margin: 12.0);
        _vm.SaveWindowPosition(Left, Top);
    }

    private void PositionAtBottomRight()
    {
        var area = SystemParameters.WorkArea;
        var width = ActualWidth > 0 ? ActualWidth : Width;
        var height = ActualHeight > 0 ? ActualHeight : 64;
        Left = Math.Max(area.Left + 12, area.Right - width - 16);
        Top = Math.Max(area.Top + 12, area.Bottom - height - 16);
    }

    private void OnSourceInitialized(object? sender, EventArgs e)
    {
        Win32WindowHelper.ApplyToolWindowStyle(this);
        Win32WindowHelper.SetClickThrough(this, _vm.ClickThrough);
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        Win32WindowHelper.SnapAndClampToWorkArea(this, snapThreshold: 0);
    }

    private void OnWindowSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (!IsLoaded || _isDragging) return;
        // Keep the widget inside its current monitor's work area when expanding near the bottom edge.
        Win32WindowHelper.SnapAndClampToWorkArea(this, snapThreshold: 0);
    }

    private void OnViewModelPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(WidgetViewModel.ClickThrough))
        {
            Win32WindowHelper.SetClickThrough(this, _vm.ClickThrough);
        }
    }

    private void PillHeader_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (IsInsideButton(e.OriginalSource as DependencyObject))
        {
            return;
        }

        if (e.ClickCount == 2)
        {
            _dragPending = false;
            _vm.IsExpanded = !_vm.IsExpanded;
            e.Handled = true;
            return;
        }

        if (_vm.LockPosition)
        {
            return;
        }

        _dragPending = true;
        _dragStartLocal = e.GetPosition(this);
        e.Handled = true;
    }

    private void PillHeader_MouseMove(object sender, System.Windows.Input.MouseEventArgs e)
    {
        if (!_dragPending) return;
        if (e.LeftButton != MouseButtonState.Pressed)
        {
            _dragPending = false;
            return;
        }

        var current = e.GetPosition(this);
        if (Math.Abs(current.X - _dragStartLocal.X) < 3 && Math.Abs(current.Y - _dragStartLocal.Y) < 3)
        {
            return;
        }

        _dragPending = false;
        _isDragging = true;
        try
        {
            DragMove();
        }
        catch (InvalidOperationException)
        {
            // Mouse button was released before DragMove started.
        }
        finally
        {
            _isDragging = false;
        }

        Win32WindowHelper.SnapAndClampToWorkArea(this);
        _vm.SaveWindowPosition(Left, Top);
        e.Handled = true;
    }

    private void PillHeader_MouseLeftButtonUp(object sender, MouseButtonEventArgs e)
    {
        _dragPending = false;
    }

    private static bool IsInsideButton(DependencyObject? source)
    {
        while (source is not null)
        {
            if (source is System.Windows.Controls.Primitives.ButtonBase)
            {
                return true;
            }

            source = VisualTreeHelper.GetParent(source);
        }

        return false;
    }

    protected override void OnClosed(EventArgs e)
    {
        _vm.PropertyChanged -= OnViewModelPropertyChanged;
        base.OnClosed(e);
    }
}
