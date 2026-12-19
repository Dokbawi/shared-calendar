using System.Text.Json;
using System.Text.Json.Serialization;

namespace SharedCalendar.Desktop;

internal sealed record WindowLayout(int X, int Y, int Width, int Height, int Opacity)
{
    [JsonIgnore]
    internal Rectangle Bounds => new(X, Y, Width, Height);
}

internal sealed class WindowSettings(string path)
{
    internal const int MinOpacity = 55;
    internal const int DefaultOpacity = 88;

    internal WindowLayout Restore(Rectangle defaultArea, IReadOnlyList<Rectangle> workingAreas,
        Size minimumSize, Size defaultSize)
    {
        WindowLayout? saved = null;
        try
        {
            using var input = File.OpenRead(path);
            if (input.Length <= 4096) saved = JsonSerializer.Deserialize<WindowLayout>(input);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }

        var defaultWidth = Math.Min(defaultSize.Width, (int)(defaultArea.Width * .84));
        var defaultHeight = Math.Min(defaultSize.Height, (int)(defaultArea.Height * .84));
        var defaults = new Rectangle(defaultArea.X + (defaultArea.Width - defaultWidth) * 3 / 4,
            defaultArea.Y + (defaultArea.Height - defaultHeight) / 2, defaultWidth, defaultHeight);
        var bounds = saved is { Width: > 0 and <= 65536, Height: > 0 and <= 65536,
            X: >= -65536 and <= 65536, Y: >= -65536 and <= 65536 } ? saved.Bounds : defaults;
        bounds = Constrain(bounds, defaultArea, workingAreas, minimumSize);
        var opacity = saved?.Opacity is >= MinOpacity and <= 100 ? saved.Opacity : DefaultOpacity;
        return new WindowLayout(bounds.X, bounds.Y, bounds.Width, bounds.Height, opacity);
    }

    internal static Rectangle Constrain(Rectangle bounds, Rectangle defaultArea,
        IReadOnlyList<Rectangle> workingAreas, Size minimumSize)
    {
        var area = defaultArea;
        long largestOverlap = 0;
        foreach (var workingArea in workingAreas)
        {
            var intersection = Rectangle.Intersect(bounds, workingArea);
            var overlap = (long)intersection.Width * intersection.Height;
            if (overlap <= largestOverlap) continue;
            largestOverlap = overlap;
            area = workingArea;
        }

        var width = Math.Clamp(bounds.Width, Math.Min(minimumSize.Width, area.Width), area.Width);
        var height = Math.Clamp(bounds.Height, Math.Min(minimumSize.Height, area.Height), area.Height);
        return new Rectangle(Math.Clamp(bounds.X, area.Left, area.Right - width),
            Math.Clamp(bounds.Y, area.Top, area.Bottom - height), width, height);
    }

    internal bool Save(WindowLayout layout)
    {
        var temporary = path + ".tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using (var output = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(output, layout);
                output.Flush(flushToDisk: true);
            }
            File.Move(temporary, path, overwrite: true);
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            TryRemoveTemporary(temporary);
            return false;
        }
    }

    private static void TryRemoveTemporary(string temporary)
    {
        try { File.Delete(temporary); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
