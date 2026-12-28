import { spawnSync } from 'node:child_process';
import electron from 'electron';
import { build } from 'esbuild';
const mode = process.argv[2];
if (!['--capture-demo', '--self-test', '--smoke'].includes(mode))
  throw Error('Expected a hardware-free verification mode');
const outfile = 'out/desktop-smoke.cjs';
if (mode === '--smoke')
  await build({
    entryPoints: ['tests/desktop-smoke.ts'],
    bundle: true,
    external: ['electron'],
    platform: 'node',
    outfile,
  });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
const args = mode === '--smoke' ? [outfile, '--mute-audio'] : ['.', mode, '--mute-audio'];
const selfTest = mode === '--self-test';
const runs = selfTest ? 5 : 1;
// On Windows Start-Process -Wait waits for the whole job, even when a helper's parent
// has already exited. A snapshot by parent PID after all five runs misses those helpers.
const launcher = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `$ErrorActionPreference = 'Stop'
   # Start-Process waits for descendants but leaves them alive if Node times out PowerShell.
   # Only this launcher owns the outer job handle. Closing it ends this run's whole tree.
   Add-Type -Name VerificationJob -Namespace Thor -MemberDefinition @'
     [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
     [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int info, byte[] data, int size);
     [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
     public static void Attach(int parentId) {
       var job = CreateJobObject(IntPtr.Zero, null);
       // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
       var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
       BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
       if (!SetInformationJobObject(job, 9, limits, limits.Length) ||
           !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
         throw new InvalidOperationException("Cannot isolate the verification process tree");
       var parent = System.Diagnostics.Process.GetProcessById(parentId);
       System.Threading.ThreadPool.QueueUserWorkItem(delegate { parent.WaitForExit(); Environment.Exit(1); });
     }
'@
   [Thor.VerificationJob]::Attach(${process.pid})
   for ($i = 0; $i -lt ${runs}; $i++) {
     # A record separator keeps each launch's report distinct, including empty reports.
     if ($i -gt 0) { [Console]::Out.Write([char]30) }
     $app = Start-Process -FilePath $env:THOR_ELECTRON -ArgumentList '${args.join(' ')}' -NoNewWindow -PassThru -Wait
     if ($app.ExitCode -ne 0) { exit $app.ExitCode }
   }`,
];
const result = spawnSync('powershell.exe', launcher, {
  stdio: selfTest ? 'pipe' : ['ignore', 'inherit', 'inherit'],
  encoding: 'utf8',
  env: { ...env, THOR_ELECTRON: electron },
  timeout: 120_000,
  windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

if (selfTest) {
  // Teardown races show up only on some runs, as a late warning after every check has passed.
  const { stdout, stderr } = result;
  const reports = stdout.split('\x1e');
  process.stdout.write(reports.join(''));
  process.stderr.write(stderr);
  try {
    if (
      stderr ||
      reports.length !== runs ||
      !reports.every((report) => JSON.parse(report).ok === true)
    )
      process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
  console.log(process.exitCode ? 'Self-test failed.' : `${runs} clean self-tests, no leftovers.`);
}
