window.__ModuleLoader__.load({
  id: "dsh-plugin-harness-bridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const reactDom = require("react-dom");
    const h = react.createElement;

    const PANEL_ORIGIN_FALLBACK = "http://127.0.0.1:3085/";

    /**
     * The panel lives in a cross-origin iframe, so it cannot read the host's
     * CSS variables. Resolve the handful of aliases it needs to concrete
     * colors (including var() and color-mix() chains) and hand them over in
     * the query string. If the host changes theme, the next open picks it up.
     */
    function resolveColor(variable, fallback) {
      const raw = getComputedStyle(document.body).getPropertyValue(variable).trim();
      if (raw.length === 0) return fallback;
      const probe = document.createElement("span");
      probe.style.display = "none";
      probe.style.color = `var(${variable})`;
      document.body.appendChild(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value && value.length > 0 ? value : fallback;
    }

    function inkFor(color, fallback) {
      const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(color);
      if (!match) return fallback;
      const luminance = (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255;
      return luminance > 0.62 ? "#0b1220" : "#ffffff";
    }

    function encodeTokens(tokens) {
      const bytes = new TextEncoder().encode(JSON.stringify(tokens));
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function panelUrl(base) {
      const dark = document.body.hasAttribute("data-ds-dark-theme");
      const primary = resolveColor("--dsw-alias-state-business-primary", dark ? "#4c8dff" : "#3b6fb6");
      const tokens = {
        bg: resolveColor("--dsw-alias-bg-base", dark ? "#171717" : "#f7f7f8"),
        panel: resolveColor("--dsw-alias-bg-layer-1", dark ? "#1c1c1f" : "#ffffff"),
        card: resolveColor("--dsw-alias-bg-layer-1", dark ? "#212124" : "#ffffff"),
        raised: resolveColor("--dsw-alias-bg-layer-2", dark ? "#27272b" : "#f0f0f2"),
        border: resolveColor("--dsw-alias-border-l1", "rgba(128,128,128,.2)"),
        border2: resolveColor("--dsw-alias-border-l2", "rgba(128,128,128,.3)"),
        text: resolveColor("--dsw-alias-label-primary", dark ? "#f2f2f3" : "#1b1b1f"),
        muted: resolveColor("--dsw-alias-label-secondary", dark ? "#a6a6ac" : "#5c5c66"),
        faint: resolveColor("--dsw-alias-label-tertiary", dark ? "#77777e" : "#87878f"),
        primary,
        primaryInk: inkFor(primary, "#ffffff"),
        teal: resolveColor("--dsw-alias-state-success-primary", "#35b7a8"),
        red: resolveColor("--dsw-alias-state-error-primary", "#f06a6a"),
        amber: resolveColor("--dsw-alias-state-warn-primary", "#d6a45e"),
        dark: dark ? "1" : "0"
      };
      const params = new URLSearchParams();
      params.set("theme", dark ? "dark" : "light");
      params.set("tokens", encodeTokens(tokens));
      return `${base}?${params.toString()}`;
    }

    /**
     * The gateway port is editable in the panel. A loopback discovery
     * endpoint on the old default port reports the live panel URL; if it is
     * unreachable, 3085 is still the safe fallback.
     */
    function resolvePanelBase() {
      return fetch("http://127.0.0.1:3085/__bridge", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : undefined))
        .then((value) => {
          const candidate = value && typeof value.panelUrl === "string" ? value.panelUrl : "";
          return /^http:\/\/127\.0\.0\.1:\d+\/$/.test(candidate) ? candidate : PANEL_ORIGIN_FALLBACK;
        })
        .catch(() => PANEL_ORIGIN_FALLBACK);
    }

    /**
     * Open state is shared by the sidebar footer entry and the settings card:
     * either one raises the same in-app layer, and the layer is rendered by
     * the footer entry (always mounted while the sidebar is).
     */
    const listeners = new Set();
    let panelOpen = false;
    function setPanelOpen(next) {
      panelOpen = next;
      for (const listener of listeners) listener();
    }
    function usePanelOpen() {
      const [, force] = react.useState(0);
      react.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        return () => listeners.delete(listener);
      }, []);
      return [panelOpen, setPanelOpen];
    }

    const colors = {
      text: "var(--dsw-alias-label-primary)",
      muted: "var(--dsw-alias-label-tertiary)",
      border: "var(--dsw-alias-border-l2)",
      hover: "var(--dsw-alias-interactive-bg-hover)",
      base: "var(--dsw-alias-bg-base)",
      layer: "var(--dsw-alias-bg-layer-1)"
    };
    const mark = {
      width: 18,
      height: 18,
      flex: "none",
      borderRadius: 5,
      background: "linear-gradient(140deg, #E08A6D, #B9542F)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center"
    };
    const entryButton = {
      display: "flex",
      alignItems: "center",
      gap: 8,
      width: "100%",
      minHeight: 30,
      padding: "4px 8px",
      borderRadius: "var(--dsw-radius-sm)",
      border: 0,
      background: "transparent",
      color: colors.muted,
      fontSize: 11.5,
      fontFamily: "inherit",
      cursor: "pointer",
      textAlign: "left"
    };
    const overlay = {
      position: "fixed",
      inset: 0,
      zIndex: 2147483000,
      background: "rgba(0,0,0,.45)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: 18
    };
    const dialog = {
      width: "min(1180px, 94vw)",
      height: "88vh",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
      borderRadius: 14,
      border: `1px solid ${colors.border}`,
      background: colors.base,
      boxShadow: "0 28px 70px rgba(0,0,0,.45)",
      color: colors.text
    };
    const header = {
      display: "flex",
      alignItems: "center",
      gap: 10,
      flex: "none",
      height: 42,
      padding: "0 10px 0 14px",
      borderBottom: `1px solid ${colors.border}`
    };
    const headerButtons = { marginLeft: "auto", display: "flex", gap: 6 };
    const headerButton = {
      height: 26,
      padding: "0 10px",
      borderRadius: 7,
      border: `1px solid ${colors.border}`,
      background: colors.layer,
      color: colors.text,
      fontSize: 11,
      fontFamily: "inherit",
      cursor: "pointer"
    };

    function BridgeGlyph({ size = 14 }) {
      return h("div", { style: { ...mark, width: size + 4, height: size + 4 } },
        h("svg", { width: size, height: size, viewBox: "0 0 32 32" },
          h("path", { d: "M8 23V13.5M24 23V13.5M8 17.2C11.2 12.2 20.8 12.2 24 17.2", fill: "none", stroke: "#fff", strokeWidth: 2, strokeLinecap: "round" }),
          h("circle", { cx: 16, cy: 17.2, r: 2.4, fill: "#fff" })
        )
      );
    }

    /** In-app panel layer: the management page itself is served by the plugin. */
    function BridgeOverlay() {
      const [open] = usePanelOpen();
      const [revision, setRevision] = react.useState(0);
      const [panelBase, setPanelBase] = react.useState(PANEL_ORIGIN_FALLBACK);
      react.useEffect(() => {
        if (!open) return undefined;
        let cancelled = false;
        resolvePanelBase().then((base) => {
          if (!cancelled) setPanelBase(base);
        });
        return () => { cancelled = true; };
      }, [open]);
      react.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === "Escape") setPanelOpen(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [open]);
      if (!open) return null;
      return reactDom.createPortal(h("div", {
        style: overlay,
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) setPanelOpen(false);
        }
      }, h("div", { style: dialog, role: "dialog", "aria-label": "Harness Bridge" },
        h("div", { style: header },
          h(BridgeGlyph, { size: 15 }),
          h("b", { style: { fontSize: 12.5, fontWeight: 600 } }, "Harness Bridge"),
          h("span", { style: { fontSize: 10.5, color: colors.muted } }, `${panelBase.replace(/^http:\/\//, "").replace(/\/$/, "")} · 仅本机`),
          h("div", { style: headerButtons },
            h("button", { type: "button", style: headerButton, onClick: () => setRevision((value) => value + 1) }, "刷新"),
            h("button", { type: "button", style: headerButton, onClick: () => setPanelOpen(false) }, "关闭")
          )
        ),
        h("iframe", {
          key: revision,
          src: panelUrl(panelBase),
          title: "Harness Bridge 管理面板",
          style: { flex: "auto", width: "100%", minHeight: 0, border: 0, background: colors.base },
          referrerPolicy: "no-referrer",
          allow: "clipboard-write"
        })
      )), document.body);
    }

    /** Sidebar footer entry, rendered directly above the account/settings area. */
    function BridgeEntry({ wide }) {
      const [hover, setHover] = react.useState(false);
      const [, setOpen] = usePanelOpen();
      return h(react.Fragment, null,
        h("button", {
          type: "button",
          "aria-label": "Harness Bridge",
          title: wide ? undefined : "Harness Bridge",
          style: { ...entryButton, ...(hover ? { background: colors.hover, color: colors.text } : {}), ...(wide ? {} : { justifyContent: "center" }) },
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          onClick: () => setOpen(true)
        },
          h(BridgeGlyph),
          wide ? h("span", { style: { fontWeight: 600 } }, "Harness Bridge") : null
        ),
        h(BridgeOverlay)
      );
    }

    const card = {
      border: `1px solid ${colors.border}`,
      borderRadius: "var(--dsw-radius-lg)",
      background: colors.layer,
      padding: "16px 18px",
      display: "flex",
      alignItems: "center",
      gap: "14px",
      color: colors.text
    };
    const title = { fontSize: 14, fontWeight: 600, margin: 0, letterSpacing: "-0.01em" };
    const body = { fontSize: 11.5, color: colors.muted, margin: "4px 0 0", lineHeight: 1.6 };
    const button = {
      marginLeft: "auto",
      height: 30,
      padding: "0 12px",
      borderRadius: 8,
      border: `1px solid ${colors.border}`,
      background: colors.layer,
      color: colors.text,
      fontSize: 11.5,
      fontWeight: 600,
      cursor: "pointer",
      flex: "none"
    };

    function SettingsCard() {
      const [, setOpen] = usePanelOpen();
      return h("div", { style: card },
        h(BridgeGlyph, { size: 22 }),
        h("div", { style: { minWidth: 0 } },
          h("h3", { style: title }, "Harness Bridge"),
          h("p", { style: body }, "网关开关、配对、设备、scope 与审计在应用内管理面板里；面板只绑 127.0.0.1。")
        ),
        h("button", { style: button, onClick: () => setOpen(true) }, "打开管理面板")
      );
    }

    exports.inject = ["slots"];
    exports.apply = (ctx) => {
      ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
        name: "sidebar.footer.action",
        id: "harness-bridge",
        inject: () => ({})
      }, BridgeEntry));
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "harness-bridge",
        order: 60,
        label: () => "Harness Bridge",
        inject: () => ({})
      }, SettingsCard));
    };
    return module.exports;
  }
});
