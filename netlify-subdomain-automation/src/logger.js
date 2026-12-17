// Tiny zero-dependency console logger with colors and indentation.

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (code, text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);

export const color = {
  dim: (t) => paint('2', t),
  bold: (t) => paint('1', t),
  red: (t) => paint('31', t),
  green: (t) => paint('32', t),
  yellow: (t) => paint('33', t),
  blue: (t) => paint('34', t),
  cyan: (t) => paint('36', t),
};

export const logger = {
  info: (msg) => console.log(msg),
  step: (msg) => console.log(`   ${color.dim('-')} ${msg}`),
  ok: (msg) => console.log(`   ${color.green('ok')} ${msg}`),
  warn: (msg) => console.log(`   ${color.yellow('!!')} ${msg}`),
  err: (msg) => console.log(`   ${color.red('xx')} ${msg}`),
  heading: (msg) => console.log(`\n${color.bold(msg)}`),
  blank: () => console.log(''),
};
