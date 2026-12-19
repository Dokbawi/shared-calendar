namespace SharedCalendar.Desktop;

internal sealed class DesktopInstance : IDisposable
{
    private readonly Mutex mutex;
    private readonly EventWaitHandle show;
    private RegisteredWaitHandle? wait;

    internal DesktopInstance(string name, string? showInstance = null)
    {
        mutex = new Mutex(false, name);
        try { IsPrimary = mutex.WaitOne(0); }
        catch (AbandonedMutexException) { IsPrimary = true; }
        show = new EventWaitHandle(false, EventResetMode.AutoReset, (showInstance ?? name) + ".Show");
    }

    internal bool IsPrimary { get; }

    internal void RequestShow() => show.Set();

    internal void OnShow(Action callback) => wait = ThreadPool.RegisterWaitForSingleObject(
        show, (_, _) => callback(), null, Timeout.Infinite, executeOnlyOnce: false);

    public void Dispose()
    {
        wait?.Unregister(null);
        show.Dispose();
        if (IsPrimary) mutex.ReleaseMutex();
        mutex.Dispose();
    }
}
