import { defineConfig, type WxtViteConfig } from "wxt";
import preact from "@preact/preset-vite";
import Icons from "unplugin-icons/vite";

type VitePlugin = Extract<NonNullable<WxtViteConfig["plugins"]>[number], { name: string }>;

const PI_OAUTH_LOADER = "/@earendil-works/pi-ai/dist/auth/oauth/load.js";
const PI_OAUTH_IMPORT = "import(__rewriteRelativeImportExtension(runtimeSpecifier))";

/**
 * Rewrites dependency code that `web-ext lint` flags but bside never needs:
 * - `Function('return this')()` (lodash via Slate, core-js in pdf.js's legacy
 *   build) is a global-object fallback; `globalThis` is the same object.
 * - Pi's OAuth loader imports Node-only sign-in flows by a variable path; bside
 *   signs in with ChatGPT itself, so the import is refused instead.
 * - decode-named-character-reference's browser build decodes through
 *   `innerHTML`; its default build uses a lookup table.
 */
function lintCleanDependencies(): VitePlugin {
  return {
    name: "bside:lint-clean-dependencies",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source !== "decode-named-character-reference") return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved && { ...resolved, id: resolved.id.replace(/index\.dom\.js$/, "index.js") };
    },
    transform(code, id) {
      const [path = id] = id.split("?");
      if (!path.includes("/node_modules/")) return null;
      let next = code.replaceAll("Function('return this')()", "globalThis");
      if (path.endsWith(PI_OAUTH_LOADER)) {
        if (!next.includes(PI_OAUTH_IMPORT)) this.warn("Pi's OAuth loader changed; its dynamic import is no longer stubbed.");
        next = next.replace(PI_OAUTH_IMPORT, `Promise.reject(new Error("Pi's OAuth sign-in flows are not bundled."))`);
      }
      return next === code ? null : { code: next, map: null };
    },
  };
}

const CSP =
  "default-src 'self'; script-src 'self'; object-src 'none'; connect-src 'self' https://api.openai.com https://auth.openai.com https://www.youtube.com https://mcp.notion.com https://ai.todoist.net https://todoist.com; img-src 'self' data:; style-src 'self' 'unsafe-inline'";

export default defineConfig({
  browser: "firefox",
  manifestVersion: 2,
  // WXT's default Firefox source ZIP globs the working tree. Release sources
  // must come only from scripts/source-submission.mjs's committed allowlist.
  zip: { zipSources: false },
  vite: () => ({
    plugins: [
      preact(),
      Icons({ compiler: "jsx", jsx: "preact" }),
      lintCleanDependencies(),
    ],
  }),
  manifest: {
    description: "A sidebar for ChatGPT that can operate your tabs.",
    browser_specific_settings: {
      gecko: {
        id: "bside@tsuni.dev",
        // Firefox's built-in data-transmission consent starts at desktop 140.
        // Tasks can include sensitive page/account content: see docs/privacy.md.
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: [
            "authenticationInfo",
            "browsingActivity",
            "financialAndPaymentInfo",
            "healthInfo",
            "locationInfo",
            "personalCommunications",
            "personallyIdentifyingInfo",
            "searchTerms",
            "websiteActivity",
            "websiteContent",
          ],
        },
      },
      gecko_android: { strict_min_version: "142.0" },
    },
    icons: { "32": "icon.svg" },
    permissions: [
      "storage",
      // User-authored local scheduled tasks (docs/automation.md): one-shot
      // wakeups, no catch-up runs after a browser restart.
      "alarms",
      // Private generic hints only, behind an explicit opt-in (default off).
      "notifications",
      "cookies",
      "identity",
      "webRequest",
      "webRequestBlocking",
      "tabHide",
      "sessions",
      // web.search runs the user's default engine in the hidden search tab
      // (search.query); no search service or API of bside's own.
      "search",
      // "Ask bside about this selection / link / image / page" in the page's
      // context menu (lib/background/context-menu.ts).
      "menus",
      "https://api.openai.com/*",
      "https://auth.openai.com/*",
      // MCP directory servers (lib/mcp/servers.ts): Notion's MCP and OAuth
      // server, Todoist's MCP server, and Todoist's OAuth server.
      "https://mcp.notion.com/*",
      "https://ai.todoist.net/*",
      "https://todoist.com/*",
      // Page content scripts, tab URLs, the sign-in callback filter, site API
      // requests, and tabs.captureTab (screenshots), which requires <all_urls>.
      "<all_urls>",
    ],
    content_security_policy: {
      extension_pages: CSP,
    },
    browser_action: {
      default_icon: "icon.svg",
      default_title: "Toggle sidebar",
    },
    // Ctrl+Shift+Y is Firefox's Downloads on Linux and Cmd+Shift+B its
    // bookmarks toolbar on macOS; Alt+Shift+B and Control+Shift+B are free.
    // Users change or clear these in about:addons → Manage Extension Shortcuts.
    commands: {
      "_execute_sidebar_action": {
        suggested_key: { default: "Alt+Shift+B", mac: "MacCtrl+Shift+B" },
        description: "Open or close the bside sidebar",
      },
      "new-chat": { description: "Start a new bside chat" },
    },
  },
  hooks: {
    // In dev mode, Vite's HMR client inside the sidepanel/options pages
    // opens a WebSocket back to the dev server at `wxt.server.origin`. The
    // port is chosen at runtime (WXT falls back to another port if 3000 is
    // taken), so it can't be a static CSP entry — widen `connect-src` here,
    // once the real origin is known, and only for dev builds.
    "build:manifestGenerated": (wxt, manifest) => {
      if (!wxt.server) return;
      const csp = manifest.content_security_policy;
      if (!csp || typeof csp !== "object" || !csp.extension_pages) return;
      const wsOrigin = wxt.server.origin.replace(/^http/, "ws");
      csp.extension_pages = csp.extension_pages.replace(
        /connect-src ([^;]*)/,
        (_match, sources) => `connect-src ${sources} ${wsOrigin}`,
      );
    },
  },
});
