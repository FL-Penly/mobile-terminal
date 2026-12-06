import { build } from 'esbuild'
import { packUnicodeRanges } from './build-unicode-ranges.mjs'

// The published ESM addons each embed their own xterm internals. Bundle the
// sources shipped in those same locked packages once, including shared enums
// and the legacy decorators used for xterm's service injection.
/** @returns {import('vite').Plugin} */
export function bundleXterm() {
  const sources = {
    '@xterm/xterm': 'xterm/src/browser/public/Terminal.ts',
    '@xterm/addon-clipboard': 'addon-clipboard/src/ClipboardAddon.ts',
    '@xterm/addon-fit': 'addon-fit/src/FitAddon.ts',
    '@xterm/addon-unicode11': 'addon-unicode11/src/Unicode11Addon.ts',
    '@xterm/addon-webgl': 'addon-webgl/src/WebglAddon.ts',
  }
  const id = '\0bundled-xterm'
  let root
  return {
    name: 'bundle-xterm',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) { root = config.root },
    resolveId(source) {
      if (Object.hasOwn(sources, source)) return id
    },
    async load(module) {
      if (module !== id) return
      const packages = `${root}/node_modules/@xterm`
      const result = await build({
        stdin: {
          contents: Object.values(sources).map(path => `export * from ${JSON.stringify(packages + '/' + path)}`).join('\n'),
          resolveDir: root,
        },
        alias: Object.fromEntries(['browser', 'common', 'vs'].map(name => [name, `${packages}/xterm/src/${name}`])),
        tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
        // The addons are in the same compilation. Keep the two internals used
        // by xterm-zerolag-input's cell measurement outside this bundle.
        mangleProps: /^_[a-zA-Z]/,
        reserveProps: /^_(core|renderService)$/,
        // Minify the shared addon code before Vite combines it with the app.
        // Inline notices avoid a separate list of source paths in the HTML.
        minify: true,
        legalComments: 'inline',
        target: 'esnext',
        bundle: true,
        plugins: [packUnicodeRanges(packages)],
        format: 'esm',
        write: false,
      })
      return result.outputFiles[0].text
    },
  }
}
