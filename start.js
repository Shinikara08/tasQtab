// Cross-shell launcher: clears ELECTRON_RUN_AS_NODE (which makes Electron behave
// as plain Node and breaks main-process APIs) and spawns the Electron binary.
const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

const electronPath = require('electron');
const child = spawn(electronPath, [path.join(__dirname)], {
  stdio: 'inherit',
  env,
  windowsHide: false
});

child.on('close', (code) => process.exit(code ?? 0));
['SIGINT', 'SIGTERM'].forEach((sig) =>
  process.on(sig, () => { if (!child.killed) child.kill(sig); })
);
