using System;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Threading;

namespace ProductDiagnosis
{
    internal sealed class DesktopInstance : IDisposable
    {
        private readonly Mutex mutex;
        private readonly EventWaitHandle activation;
        private RegisteredWaitHandle listener;
        internal bool IsPrimary { get; private set; }

        internal DesktopInstance(string root)
        {
            // Scope the UI to the user's session and the installation, including legacy EXE names.
            string identity;
            using (var user = WindowsIdentity.GetCurrent())
                identity = user.User.Value + "|" + Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant();
            string name;
            using (var sha = SHA256.Create())
                name = @"Local\PulsarFetch-" + BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(identity))).Replace("-", "");

            mutex = new Mutex(false, name);
            try
            {
                // Create the event before taking ownership, so activation during startup is queued.
                activation = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-activate");
                try { IsPrimary = mutex.WaitOne(0); }
                catch (AbandonedMutexException) { IsPrimary = true; }
            }
            catch
            {
                if (activation != null) activation.Dispose();
                mutex.Dispose();
                throw;
            }
        }

        internal void ActivatePrimary() { activation.Set(); }

        internal void Listen(Dispatcher dispatcher, Action restore)
        {
            listener = ThreadPool.RegisterWaitForSingleObject(activation, delegate {
                dispatcher.BeginInvoke(restore);
            }, null, Timeout.Infinite, false);
        }

        public void Dispose()
        {
            if (listener != null) listener.Unregister(null);
            activation.Dispose();
            if (IsPrimary) mutex.ReleaseMutex();
            mutex.Dispose();
        }
    }
}
