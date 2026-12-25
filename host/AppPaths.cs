// Where the app keeps its data. One place, so everything of an instance (logins, WebView2 profile, window
// positions) moves together.

using System;
using System.IO;

namespace StreamDirector;

internal static class AppPaths
{
    // For tests: an instance with its own data folder neither sees nor touches the user's logins
    private const string DataFolderVariable = "STREAMDIRECTOR_DATA_FOLDER";
    private const string DefaultFolderName = "StreamDirector";

    public static readonly string DataFolder = ResolveDataFolder();

    public static string InDataFolder(params string[] parts) => Path.Combine([DataFolder, .. parts]);

    private static string ResolveDataFolder()
    {
        var overridden = Environment.GetEnvironmentVariable(DataFolderVariable);
        if (!string.IsNullOrWhiteSpace(overridden)) return Path.GetFullPath(overridden);

        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DefaultFolderName);
    }
}
