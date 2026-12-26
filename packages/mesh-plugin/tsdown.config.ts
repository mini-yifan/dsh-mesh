import { defineConfig } from 'tsdown'

/**
 * The desktop and phone installs do not run `pnpm install` for this package.
 * Bundle everything that is not a DSH host service, and leave `@deepseek-ai/*`
 * to the host's own module tree.
 *
 * `werift` is the pure-JS WebRTC backend and MUST be inlined: neither the
 * desktop bundle (`packages/bundle/dist/mesh`) nor the Android rootfs carries
 * an installed werift tree, so an external `import('werift')` fails and
 * `AdaptiveTransport` falls back to Relay for every session — LAN/P2P never
 * engages and every byte crosses the public server. Native backends
 * (`@roamhq/wrtc`, `.node`) stay external: they are optional native loads that
 * the runtime probes at first RTC use.
 */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'device-agent': 'src/device-agent.ts',
    'return-files': 'src/return-files.ts',
    'remote-direct-tools': 'src/remote-direct-tools.ts',
    'memory-tools': 'src/memory-tools.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'bundle',
  dts: false,
  clean: true,
  sourcemap: false,
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^node:/, '@roamhq/wrtc'],
    alwaysBundle: [
      /^ds-harness-remote/,
      /^@dsh-remote\//,
      /^@dsh-mesh\//,
      /^@xterm\//,
      /^@noble\//,
      'ws',
      'zod',
      'qrcode',
      // Pure JS: no native addon to probe, and the packed installs have no
      // dependency tree to resolve it from at runtime.
      'werift',
    ],
  },
})
