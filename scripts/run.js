// Launches Electron with a clean environment. Some hosts (e.g. VS Code extensions)
// set ELECTRON_RUN_AS_NODE=1, which would make Electron behave like plain Node.
const { spawn } = require('child_process');
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, ['.', ...process.argv.slice(2)], {
  cwd: require('path').join(__dirname, '..'),
  env,
  stdio: 'inherit',
  windowsHide: false,
});
child.on('close', (code) => process.exit(code ?? 0));
