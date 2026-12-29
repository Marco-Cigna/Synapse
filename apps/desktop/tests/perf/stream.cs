using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

static class StreamStandIn
{
    static void Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "auth")
        {
            Console.WriteLine(@"{""loggedIn"": true, ""apiProvider"": ""firstParty""}");
            return;
        }
        Console.In.ReadToEnd();
        int chunks = 500;
        string cfgFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "chunks.txt");
        if (File.Exists(cfgFile))
        {
            int.TryParse(File.ReadAllText(cfgFile).Trim(), out chunks);
        }
        var watch = Stopwatch.StartNew();
        for (int i = 0; i < chunks; i++)
        {
            long targetMs = i * 20L;
            int waitMs = (int)(targetMs - watch.ElapsedMilliseconds);
            if (waitMs > 0)
            {
                Thread.Sleep(waitMs);
            }
            string piece = (i % 12 == 11) ? "word.\n" : "token" + i + " ";
            Console.WriteLine(
                @"{""type"": ""stream_event"", ""event"": {""delta"": {""text"": """
                    + piece.Replace("\n", "\\n")
                    + @"""}}}"
            );
            Console.Out.Flush();
        }
        Console.WriteLine(@"{""type"": ""result"", ""is_error"": false}");
    }
}
