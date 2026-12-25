using System;
using System.Security.Cryptography;

namespace StreamDirector;

/// <summary>A short, name-safe fingerprint — for folder and kernel object names, not for security.</summary>
internal static class ShortHash
{
    private const int Length = 12;

    public static string Of(byte[] content)
    {
        using var sha256 = SHA256.Create();
        var hex = BitConverter.ToString(sha256.ComputeHash(content)).Replace("-", string.Empty);

        return hex.Substring(0, Length).ToLowerInvariant();
    }
}
