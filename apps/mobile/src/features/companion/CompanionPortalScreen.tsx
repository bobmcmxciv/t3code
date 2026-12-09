/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion Portal screen */
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  DEFAULT_COMPANION_PUBLIC_ORIGIN,
  resolveCompanionOrigin as resolveSharedCompanionOrigin,
} from "@t3tools/shared/companionSubscriptions";
import { useRef, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useBarOverlap, useContentBottomInset } from "../../components/ui/useBarInset";
import { IOS_NAV_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

function resolveCompanionOrigin(): string | null {
  const explicitUrl = process.env.EXPO_PUBLIC_COMPANION_PORTAL_URL?.trim();
  if (explicitUrl) {
    try {
      return new URL(explicitUrl).origin;
    } catch {
      return null;
    }
  }
  const explicitOrigin = process.env.EXPO_PUBLIC_COMPANION_ORIGIN?.trim().replace(/\/+$/, "");
  return (
    resolveSharedCompanionOrigin(null, explicitOrigin || DEFAULT_COMPANION_PUBLIC_ORIGIN) ?? null
  );
}

function resolveCompanionPortalUrl(): string | null {
  const explicitUrl = process.env.EXPO_PUBLIC_COMPANION_PORTAL_URL?.trim();
  if (explicitUrl) {
    return explicitUrl;
  }
  const origin = resolveCompanionOrigin();
  if (origin) {
    return `${origin}/_portal/`;
  }
  return null;
}

const COMPANION_ORIGIN = resolveCompanionOrigin();
const COMPANION_PORTAL_URL = resolveCompanionPortalUrl();
const COMPANION_ADMIN_URL = COMPANION_ORIGIN ? `${COMPANION_ORIGIN}/_admin/` : null;

type PortalTabKey = "status" | "projects" | "threads" | "usage" | "voice" | "fleet";

const ADMIN_QUICK_TABS: readonly { readonly key: PortalTabKey; readonly label: string }[] = [
  { key: "status", label: "节点与状态" },
  { key: "projects", label: "项目" },
  { key: "threads", label: "跨机线程" },
  { key: "usage", label: "用量" },
  { key: "voice", label: "G14语音" },
  { key: "fleet", label: "运维" },
];

export function CompanionPortalScreen() {
  const { themeAppearance } = useAppearancePreferences();
  const barOverlap = useBarOverlap();
  const contentBottomInset = useContentBottomInset();
  const safeInsets = useSafeAreaInsets();
  const workspaceTabs = useWorkspaceTabControls();
  const webViewRef = useRef<WebView<object>>(null);
  const selectDetail = useSelectWorkspaceDetail();
  const { savedConnectionsById } = useSavedRemoteConnections();

  const [activeTab, setActiveTab] = useState<PortalTabKey>("status");
  const [isAdminUser, setIsAdminUser] = useState(false);
  const [currentUrl, setCurrentUrl] = useState<string | null>(COMPANION_PORTAL_URL);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);

  const isDark = themeAppearance === "dark";
  const topInset =
    Platform.OS === "ios" ? (barOverlap > 0 ? barOverlap : safeInsets.top + IOS_NAV_BAR_HEIGHT) : 0;
  const webBottomPadding =
    Platform.OS === "ios"
      ? Math.max(
          Math.round(contentBottomInset),
          Math.round(workspaceTabs?.bottomClearance ?? 0),
          96,
        )
      : 32;

  // Map portal env slug (e.g. host-a, host-b) or native t3EnvId to the paired native EnvironmentId
  const resolveNativeEnvironmentId = (envSlug: string, t3EnvId?: string): EnvironmentId | null => {
    const direct = (t3EnvId || "").trim();
    const slug = envSlug.trim().toLowerCase();
    for (const conn of Object.values(savedConnectionsById)) {
      if (direct && String(conn.environmentId) === direct) {
        return conn.environmentId;
      }
      const host = (conn.httpBaseUrl || conn.displayUrl || "").toLowerCase();
      if (host.includes(`://${slug}.t3.`) || conn.environmentLabel.toLowerCase().includes(slug)) {
        return conn.environmentId;
      }
    }
    return null;
  };

  const switchPortalTab = (tab: PortalTabKey) => {
    setActiveTab(tab);
    if (tab === "status") {
      if (COMPANION_PORTAL_URL && currentUrl !== COMPANION_PORTAL_URL) {
        setCurrentUrl(COMPANION_PORTAL_URL);
        return;
      }
      webViewRef.current?.injectJavaScript(`
        (function(){
          try {
            if (location.pathname.indexOf('/_admin') === 0) { location.href = '/_portal/'; return; }
            if (typeof showTab === 'function') { showTab('fleet'); }
          } catch(e) {}
        })();
        true;
      `);
      return;
    }
    if (COMPANION_ADMIN_URL && currentUrl !== COMPANION_ADMIN_URL) {
      setCurrentUrl(COMPANION_ADMIN_URL);
    }
    webViewRef.current?.injectJavaScript(`
      (function(){
        try {
          if (location.pathname.indexOf('/_admin') !== 0) {
            sessionStorage.setItem('t3_mobile_pending_tab', '${tab}');
            location.href = '/_admin/';
            return;
          }
          if (typeof showTab === 'function') { showTab('${tab}'); }
        } catch(e) {}
      })();
      true;
    `);
  };

  const injectedMobileBridgeJs = `
    (function() {
      try {
        document.documentElement.classList.toggle('dark', ${isDark ? "true" : "false"});
        // Detect whether current authenticated account has Admin access (/_admin/ link or Admin page)
        var isAdmin = location.pathname.indexOf('/_admin') === 0 || !!document.querySelector('a[href="/_admin/"]') || (window.STATE && window.STATE.me && window.STATE.me.role === 'admin');
        if (window.ReactNativeWebView && isAdmin) {
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'roleDetected', isAdmin: true }));
        }
        // Apply any pending tab switch after navigating from /_portal/ -> /_admin/
        if (location.pathname.indexOf('/_admin') === 0) {
          var pendingTab = sessionStorage.getItem('t3_mobile_pending_tab');
          if (pendingTab && typeof showTab === 'function') {
            sessionStorage.removeItem('t3_mobile_pending_tab');
            showTab(pendingTab);
          }
        }
        // Intercept Portal's openThread(envId, t3EnvId, threadId) so tapping a thread opens native Mobile Thread screen
        if (!window.__t3MobileBridged) {
          window.__t3MobileBridged = true;
          var origOpenThread = window.openThread;
          if (typeof origOpenThread === 'function') {
            window.openThread = function(envId, t3EnvId, threadId) {
              if (window.ReactNativeWebView && threadId) {
                window.ReactNativeWebView.postMessage(JSON.stringify({
                  type: 'openThread',
                  envId: String(envId || ''),
                  t3EnvId: String(t3EnvId || ''),
                  threadId: String(threadId || '')
                }));
                return Promise.resolve();
              }
              return origOpenThread.apply(this, arguments);
            };
          }
          // Sync native quick-tab pill when user taps inside Portal sidebar
          var origShowTab = window.showTab;
          if (typeof origShowTab === 'function') {
            window.showTab = function(name) {
              if (window.ReactNativeWebView && name) {
                var mapped = (location.pathname.indexOf('/_admin') !== 0 && name === 'fleet') ? 'status' : String(name);
                window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'tabChanged', tab: mapped }));
              }
              return origShowTab.apply(this, arguments);
            };
          }
        }
        // Compact mobile styling inside native tab: hide duplicate web topbar & keep bottom clear of floating tab bar
        var st = document.getElementById('t3-native-mobile-style');
        if (!st) {
          st = document.createElement('style');
          st.id = 't3-native-mobile-style';
          document.head.appendChild(st);
        }
        st.textContent = 'body { -webkit-tap-highlight-color: transparent; } header.topbar { display: none !important; } .viewport { padding-top: 8px !important; padding-bottom: ${webBottomPadding}px !important; } .container { padding-top: 4px !important; }';
      } catch (e) {}
    })();
    true;
  `;

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg?.type === "roleDetected" && msg.isAdmin === true) {
        setIsAdminUser(true);
      } else if (msg?.type === "tabChanged" && typeof msg.tab === "string") {
        const valid: readonly string[] = [
          "status",
          "projects",
          "threads",
          "usage",
          "voice",
          "fleet",
        ];
        if (valid.includes(msg.tab)) {
          setActiveTab(msg.tab as PortalTabKey);
        }
      } else if (msg?.type === "openThread" && msg.threadId) {
        const nativeEnvId = resolveNativeEnvironmentId(
          String(msg.envId || ""),
          String(msg.t3EnvId || ""),
        );
        if (nativeEnvId) {
          selectDetail({
            name: "Thread",
            params: {
              environmentId: nativeEnvId,
              threadId: ThreadId.make(String(msg.threadId)),
            },
          });
        }
      }
    } catch {}
  };

  const portalUrl = currentUrl ?? COMPANION_PORTAL_URL;
  const visibleTabs = isAdminUser
    ? ADMIN_QUICK_TABS
    : [{ key: "status" as const, label: "节点与状态" }];

  if (!portalUrl) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title="节点与状态" hideBottomBorder />
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-center text-sm font-t3-medium text-foreground">
            未配置 Companion 节点面板地址
          </Text>
          <Text className="mt-2 text-center text-xs text-foreground-muted">
            请在构建时设置 EXPO_PUBLIC_COMPANION_ORIGIN 或 EXPO_PUBLIC_COMPANION_PORTAL_URL
            环境变量。
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-screen">
      <AppBar title="节点与状态" hideBottomBorder />
      {/* Offset below iOS translucent floating AppBar so quick-jump bar and WebView top are never obscured */}
      <View
        className="border-b border-border-subtle bg-header"
        style={topInset > 0 ? { paddingTop: topInset } : undefined}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 12,
            paddingTop: 4,
            paddingBottom: 8,
            gap: 6,
            alignItems: "center",
          }}
        >
          {visibleTabs.map((item) => {
            const selected = activeTab === item.key;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => switchPortalTab(item.key)}
                className={
                  selected
                    ? "rounded-full bg-primary px-2.5 py-1"
                    : "rounded-full bg-grouped-card px-2.5 py-1 active:opacity-70"
                }
              >
                <Text
                  className={
                    selected
                      ? "text-xs font-t3-semibold text-primary-foreground"
                      : "text-xs font-t3-medium text-foreground-muted"
                  }
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新工作台"
            onPress={() => {
              setErrorText(null);
              webViewRef.current?.reload();
            }}
            className="rounded-full bg-grouped-card px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">刷新</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在浏览器打开"
            onPress={() => void tryOpenExternalUrl(portalUrl)}
            className="rounded-full bg-grouped-card px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">外链 ↗</Text>
          </Pressable>
        </ScrollView>
      </View>

      <View className="relative flex-1">
        <WebView<object>
          ref={webViewRef}
          source={{ uri: portalUrl }}
          style={{ flex: 1, backgroundColor: "transparent" }}
          contentInsetAdjustmentBehavior="never"
          injectedJavaScript={injectedMobileBridgeJs}
          onMessage={handleMessage}
          onLoadStart={() => {
            setLoading(true);
            setErrorText(null);
          }}
          onLoadEnd={() => {
            setLoading(false);
            webViewRef.current?.injectJavaScript(injectedMobileBridgeJs);
          }}
          onError={(syntheticEvent) => {
            setLoading(false);
            setErrorText(syntheticEvent.nativeEvent.description || "无法连接工作台");
          }}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          domStorageEnabled
          javaScriptEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          pullToRefreshEnabled={Platform.OS === "ios"}
        />
        {loading ? (
          <View pointerEvents="none" className="absolute inset-x-0 top-3 items-center">
            <View className="flex-row items-center gap-2 rounded-full border border-border-subtle bg-grouped-card px-3 py-1.5">
              <AppActivityIndicator size="small" colorClassName="accent-primary" />
              <Text className="text-xs text-foreground-muted">正在加载工作台…</Text>
            </View>
          </View>
        ) : null}
        {errorText ? (
          <View className="absolute inset-0 items-center justify-center bg-screen px-6">
            <Text className="text-center text-sm font-t3-medium text-danger-foreground">
              {errorText}
            </Text>
            <Pressable
              onPress={() => {
                setErrorText(null);
                webViewRef.current?.reload();
              }}
              className="mt-3 rounded-xl bg-primary px-4 py-2"
            >
              <Text className="text-sm font-t3-medium text-primary-foreground">重试连接</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}
