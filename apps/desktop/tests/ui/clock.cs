using System;
using System.Runtime.InteropServices;
using System.Threading;

static class Claude
{
    [DllImport("kernel32.dll")]
    static extern void GetSystemTimePreciseAsFileTime(out long time);

    static void Main(string[] args)
    {
        if (args[0] == "auth")
        {
            Console.WriteLine(@"{""loggedIn"": true, ""apiProvider"": ""firstParty""}");
            return;
        }
        Console.In.ReadToEnd();
        for (int i = 0; i < 100; i++)
        {
            long time;
            GetSystemTimePreciseAsFileTime(out time);
            Console.WriteLine(
                @"{""type"": ""stream_event"", ""event"": {""delta"": {""text"": """
                    + (time / 10000 - 11644473600000)
                    + @" ""}}}"
            );
            Thread.Sleep(20);
        }
        Console.WriteLine(@"{""type"": ""result"", ""is_error"": false}");
    }
}
