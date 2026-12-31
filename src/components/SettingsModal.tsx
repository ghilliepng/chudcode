import React, { useEffect, useState } from 'react';
import { CodexSettingsSection } from './CodexSettingsSection';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Gamepad2,
  Image as ImageIcon,
  Palette,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Unplug,
  X,
  Loader2,
} from 'lucide-react';
import type {
  AppSettings,
  BackdropStyle,
  ClaudeMcpServerInfo,
  DiscordRpcSettings,
  DiscordRpcStatus,
  ProviderStatus,
  RemoteControlSettings,
  RemoteControlStatus,
  Session,
  ThemePresetId,
} from '../../shared/types';
import {
  DEFAULT_CHUD_CONNECT_URL,
  DEFAULT_DISCORD_RPC,
  DEFAULT_REMOTE_CONTROL,
  THEME_PRESETS, resolveThemeColors,
} from '../../shared/pricing';
import { isProviderOffered, providerConnectionLabel } from '../../shared/providerAvailability';
import type { WallpaperThemeStatus } from '../utils/useWallpaperTheme';
import { VoiceDictationCard } from './VoiceDictationCard';
import { ClaudeAccountsCard } from './ClaudeAccountsCard';
import { DotAvatarCard } from './DotAvatarCard';
import { GamingModeCard } from './GamingMode';

interface Props {
  initialTab: 'themes' | 'clis' | 'discord' | 'remote';
  /** For the list of builds and tests: whose they are, and going there. */
  sessions: Session[];
  onSelectSession: (id: string) => void;
  settings: AppSettings;
  providerStatuses: ProviderStatus[];
  onClose: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onPickWallpaper: () => Promise<unknown>;
  /** Switch to the theme generated from the wallpaper (asks for a wallpaper first when there is none). */
  onMatchWallpaper: () => Promise<void>;
  wallpaperThemeStatus: WallpaperThemeStatus;
  /** The chosen wallpaper file is missing or can't be shown. */
  wallpaperUnavailable?: boolean;
  onRefreshProviders: () => Promise<void>;
  onOpenImportClaude: () => void;
}

/** Which of Claude Code's MCP servers Gemini (Antigravity) and GPT (Codex) sessions get, plus on-demand startup settings. */
const GeminiMcpShareCard: React.FC<{
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
}> = ({ settings, onUpdateSettings }) => {
  const [servers, setServers] = useState<ClaudeMcpServerInfo[] | null>(null);
  useEffect(() => {
    let live = true;
    window.commandDeck
      .listClaudeMcpServers()
      .then((list) => live && setServers(list))
      .catch(() => live && setServers([]));
    return () => {
      live = false;
    };
  }, [settings.geminiMcpShare]);

  const onDemandEnabled = settings.onDemandMcpServers !== false;
  const eagerMap = settings.mcpEagerServers || {};
  const toggleEager = (name: string) =>
    void onUpdateSettings({ mcpEagerServers: { ...eagerMap, [name]: !eagerMap[name] } });

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
      {/* On-demand MCP command server startup */}
      <div className="flex items-center justify-between gap-4 pb-2.5 border-b border-white/[0.06]">
        <div className="space-y-0.5 min-w-0">
          <div className="font-semibold text-white text-[13px]">Start MCP command servers on first use</div>
          <p className="text-[11.5px] text-slate-400">
            Caches discovered tool lists and starts stdio MCP command servers only when an agent actually calls a tool,
            cutting idle RAM and startup latency across sessions. Turn on{' '}
            <span className="text-slate-200">Start eagerly</span> below for servers that watch files or open a port.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="Start MCP command servers on first use"
          aria-checked={onDemandEnabled}
          onClick={() => void onUpdateSettings({ onDemandMcpServers: !onDemandEnabled })}
          style={onDemandEnabled ? { backgroundColor: 'var(--accent)' } : undefined}
          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
            onDemandEnabled ? '' : 'bg-white/[0.14]'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
              onDemandEnabled ? 'translate-x-5' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {onDemandEnabled && (
        <div className="flex items-center justify-between gap-4 pb-2.5 border-b border-white/[0.06]">
          <div className="min-w-0">
            <div className="text-[12.5px] text-white font-mono truncate">chud-browser</div>
            <p className="text-[11px] text-slate-500 truncate">
              Built-in browser MCP · {eagerMap['chud-browser'] ? 'starts with every session' : 'starts on first tool call'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="Start chud-browser eagerly with every session"
            aria-checked={Boolean(eagerMap['chud-browser'])}
            onClick={() => toggleEager('chud-browser')}
            className={`px-2 py-0.5 rounded-md border text-[11px] font-medium shrink-0 transition-colors ${
              eagerMap['chud-browser']
                ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                : 'border-white/10 bg-white/[0.04] text-slate-400 hover:text-slate-200'
            }`}
          >
            {eagerMap['chud-browser'] ? 'Eager' : 'On first use'}
          </button>
        </div>
      )}

      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold text-white text-[13px]">Claude MCP servers in Gemini and GPT sessions</div>
        <p className="text-[11.5px] text-slate-400">
          Gemini (Antigravity) and GPT (Codex) sessions get these servers from your Claude Code setup (
          <code className="font-mono">~/.claude.json</code>). Servers whose settings look like they hold a key or token
          start off. Applies from a Gemini or GPT session&apos;s next message.
        </p>
      </div>
      {servers === null ? (
        <p className="text-[11.5px] text-slate-500">Reading Claude Code&apos;s MCP servers…</p>
      ) : servers.length === 0 ? (
        <p className="text-[11.5px] text-slate-500">No local (stdio) MCP servers in your Claude Code setup.</p>
      ) : (
        servers.map((s) => {
          const isEager = Boolean(eagerMap[s.name]);
          return (
            <div key={s.name} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[12.5px] text-white font-mono truncate">{s.name}</div>
                <p className="text-[11px] text-slate-500 truncate">
                  {s.command}
                  {s.looksSecret ? ' · may hold a key or token' : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onDemandEnabled && s.shared && (
                  <button
                    type="button"
                    role="switch"
                    aria-label={`Start ${s.name} eagerly with every session`}
                    aria-checked={isEager}
                    onClick={() => toggleEager(s.name)}
                    title="Toggle between starting on first tool call vs. starting eagerly with every session"
                    className={`px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors ${
                      isEager
                        ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                        : 'border-white/10 bg-white/[0.04] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {isEager ? 'Eager' : 'On first use'}
                  </button>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-label={`Give Gemini and GPT sessions ${s.name}`}
                  aria-checked={s.shared}
                  onClick={() =>
                    void onUpdateSettings({
                      geminiMcpShare: { ...(settings.geminiMcpShare || {}), [s.name]: !s.shared },
                    })
                  }
                  style={s.shared ? { backgroundColor: 'var(--accent)' } : undefined}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    s.shared ? '' : 'bg-white/[0.14]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      s.shared ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};

const BACKDROPS: { id: BackdropStyle; label: string; desc: string }[] = [
  { id: 'aurora-mesh', label: 'Aurora Mesh', desc: 'Soft atmospheric glow' },
  { id: 'cyber-grid', label: 'Cyber Grid', desc: 'HUD cockpit grid' },
  { id: 'sunset-horizon', label: 'Sunset Horizon', desc: 'Warm synth twilight' },
  { id: 'none', label: 'Pure Minimal', desc: 'Solid theme canvas' },
  { id: 'image', label: 'Custom Wallpaper', desc: 'Your image or video' },
];

export const SettingsModal: React.FC<Props> = ({
  initialTab,
  sessions,
  onSelectSession,
  settings,
  providerStatuses,
  onClose,
  onUpdateSettings,
  onPickWallpaper,
  onMatchWallpaper,
  wallpaperThemeStatus,
  wallpaperUnavailable,
  onRefreshProviders,
  onOpenImportClaude,
}) => {
  const [tab, setTab] = useState<'themes' | 'clis' | 'discord' | 'remote'>(initialTab);
  const [rpcStatus, setRpcStatus] = useState<DiscordRpcStatus | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteControlStatus | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [rotatingToken, setRotatingToken] = useState(false);

  // Chud Connect (native Chud Code Account) form state
  const [connectMode, setConnectMode] = useState<'login' | 'register'>('login');
  const [connectServerUrl, setConnectServerUrl] = useState(
    () => settings.remoteControl?.connect?.serverUrl || DEFAULT_CHUD_CONNECT_URL
  );
  const [showCustomServer, setShowCustomServer] = useState(
    () => !(settings.remoteControl?.connect?.serverUrl || DEFAULT_CHUD_CONNECT_URL)
  );
  const [connectEmail, setConnectEmail] = useState(
    () => settings.remoteControl?.connect?.userEmail || ''
  );
  const [connectPassword, setConnectPassword] = useState('');
  const [connectDisplayName, setConnectDisplayName] = useState(
    () => settings.remoteControl?.connect?.displayName || ''
  );
  const [connectMachineName, setConnectMachineName] = useState(
    () => settings.remoteControl?.connect?.machineName || ''
  );
  const [connectInviteCode, setConnectInviteCode] = useState('');
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectErr, setConnectErr] = useState<string | null>(null);
  const [connectChallengeToken, setConnectChallengeToken] = useState<string | null>(null);
  const [connectLogin2faCode, setConnectLogin2faCode] = useState('');
  const [cliSetupBusy, setCliSetupBusy] = useState<string | null>(null);
  const [cliSetupNote, setCliSetupNote] = useState<{
    provider: ProviderStatus['provider'];
    text: string;
    isError?: boolean;
  } | null>(null);

  const handleOpenProviderSetup = async (
    provider: ProviderStatus['provider'],
    action: 'install' | 'login'
  ) => {
    setCliSetupBusy(`${provider}:${action}`);
    setCliSetupNote(null);
    try {
      const res = await window.commandDeck.openProviderSetup(provider, action);
      if (!res.ok) {
        setCliSetupNote({
          provider,
          text: res.error || 'Could not launch setup.',
          isError: true,
        });
      } else if (res.openedExternal) {
        setCliSetupNote({
          provider,
          text: 'Opened download page in your browser. Switch back to Chud Code once installed.',
        });
      } else {
        setCliSetupNote({
          provider,
          text:
            action === 'install'
              ? 'Setup window opened — finish installing & signing in there, then switch back to Chud Code and it will auto-detect.'
              : 'Sign-in window opened — finish signing in there, then switch back to Chud Code.',
        });
      }
    } catch (err) {
      setCliSetupNote({
        provider,
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      setCliSetupBusy(null);
    }
  };
  const [twoFaSetup, setTwoFaSetup] = useState<{
    secret: string;
    otpauthUri: string;
    qrDataUrl?: string;
  } | null>(null);
  const [twoFaVerifyCode, setTwoFaVerifyCode] = useState('');
  const [twoFaRecoveryCodes, setTwoFaRecoveryCodes] = useState<string[] | null>(null);
  const [twoFaDisableOpen, setTwoFaDisableOpen] = useState(false);
  const [twoFaDisablePassword, setTwoFaDisablePassword] = useState('');
  const [twoFaDisableCode, setTwoFaDisableCode] = useState('');
  const [twoFaEnableOpen, setTwoFaEnableOpen] = useState(false);
  const [twoFaEnablePassword, setTwoFaEnablePassword] = useState('');
  const [revokeMsg, setRevokeMsg] = useState<string | null>(null);

  const rpcCfg: DiscordRpcSettings = {
    ...DEFAULT_DISCORD_RPC,
    ...(settings.discordRpc || {}),
  };

  const remoteCfg: RemoteControlSettings = {
    ...DEFAULT_REMOTE_CONTROL,
    ...(settings.remoteControl || {}),
  };

  useEffect(() => {
    if (tab !== 'remote') return;
    let active = true;
    const poll = () => {
      window.commandDeck
        .getRemoteControlStatus()
        .then((s) => {
          if (active) setRemoteStatus(s);
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, 2000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [tab, settings.remoteControl]);

  const updateRemote = (patch: Partial<RemoteControlSettings>) => {
    void onUpdateSettings({
      remoteControl: {
        ...remoteCfg,
        ...patch,
      },
    });
  };

  const copyText = (key: string, value: string) => {
    void navigator.clipboard.writeText(value);
    setCopiedField(key);
    setTimeout(() => setCopiedField((cur) => (cur === key ? null : cur)), 1800);
  };

  useEffect(() => {
    if (tab !== 'discord') return;
    let active = true;
    const poll = () => {
      window.commandDeck
        .getDiscordRpcStatus()
        .then((s) => {
          if (active) setRpcStatus(s);
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, 2500);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [tab, settings.discordRpc]);

  const updateRpc = (patch: Partial<DiscordRpcSettings>) => {
    void onUpdateSettings({
      discordRpc: {
        ...rpcCfg,
        ...patch,
      },
    });
  };

  // Presets leave the custom palette alone, so it is still there when the user goes back to it.
  const applyPreset = (id: ThemePresetId) => void onUpdateSettings({ themePreset: id });
  const matchingWallpaper = settings.themePreset === 'wallpaper';
  const matchSwatches = settings.wallpaperTheme?.colors;

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6">
      <div
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="w-full max-w-[780px] max-h-[85vh] rounded-2xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-white text-[15px]">Chud Code Settings</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex gap-1 px-5 pt-3 border-b border-white/[0.07] text-[12.5px]">
          <button
            type="button"
            onClick={() => setTab('themes')}
            className={`flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors ${
              tab === 'themes'
                ? 'border-brand-400 text-white font-medium'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Palette className="w-3.5 h-3.5" />
            <span>Themes & Backgrounds</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('clis')}
            className={`flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors ${
              tab === 'clis'
                ? 'border-brand-400 text-white font-medium'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>Local CLIs & Privacy</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('discord')}
            className={`flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors ${
              tab === 'discord'
                ? 'border-brand-400 text-white font-medium'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Gamepad2 className="w-3.5 h-3.5" />
            <span>Discord RPC</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('remote')}
            className={`flex items-center gap-1.5 px-3 py-2 border-b-2 transition-colors ${
              tab === 'remote'
                ? 'border-brand-400 text-white font-medium'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            <span>Remote Control</span>
            {remoteCfg.enabled && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            )}
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto composited-scroll p-5 space-y-6 text-[13px]">
          {tab === 'themes' && (
            <>
              {/* Curated Theme Presets */}
              <section className="space-y-2.5">
                <h3 className="text-[12px] uppercase tracking-wider text-slate-400 font-semibold">
                  Theme Presets
                </h3>
                <div className="grid grid-cols-3 gap-2.5">
                  {(Object.keys(THEME_PRESETS) as Array<keyof typeof THEME_PRESETS>).map((id) => {
                    const preset = THEME_PRESETS[id];
                    const selected = settings.themePreset === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => applyPreset(id)}
                        className={`p-3 rounded-xl border text-left transition-all ${
                          selected
                            ? 'border-white/40 bg-white/[0.09]'
                            : 'border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06]'
                        }`}
                      >
                        <div className="flex items-center justify-between mb-2">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: preset.colors.accent }}
                            />
                            <span
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: preset.colors.accentSecondary }}
                            />
                            <span
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: preset.colors.sidebarBg }}
                            />
                          </div>
                          {selected && <Check className="w-3.5 h-3.5 text-brand-400" />}
                        </div>
                        <div className="font-medium text-white text-[12.5px]">{preset.name}</div>
                        <div className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                          {preset.description}
                        </div>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => void onMatchWallpaper()}
                    className={`p-3 rounded-xl border text-left transition-all ${
                      matchingWallpaper
                        ? 'border-white/40 bg-white/[0.09]'
                        : 'border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-1.5 h-3.5">
                        {matchSwatches ? (
                          [matchSwatches.accent, matchSwatches.accentSecondary, matchSwatches.sidebarBg].map((color, i) => (
                            <span
                              key={i}
                              className="w-3.5 h-3.5 rounded-full border border-white/20"
                              style={{ backgroundColor: color }}
                            />
                          ))
                        ) : (
                          <ImageIcon className="w-3.5 h-3.5 text-slate-400" />
                        )}
                      </div>
                      {wallpaperThemeStatus === 'working' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-400" />
                      ) : (
                        matchingWallpaper && <Check className="w-3.5 h-3.5 text-brand-400" />
                      )}
                    </div>
                    <div className="font-medium text-white text-[12.5px]">Match Wallpaper</div>
                    <div className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                      {wallpaperThemeStatus === 'failed'
                        ? "Couldn't read this wallpaper's colours, so the theme hasn't changed"
                        : settings.wallpaperPath
                          ? 'Colours taken from your wallpaper, updated when you change it'
                          : 'Choose a wallpaper and take the colours from it'}
                    </div>
                  </button>
                </div>
              </section>

              {/* Custom Color Builder */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-[12px] uppercase tracking-wider text-slate-400 font-semibold">
                    Custom Palette
                  </h3>
                  {settings.themePreset === 'custom' ? (
                    <span className="flex items-center gap-1 text-[11.5px] text-brand-300">
                      <Check className="w-3.5 h-3.5" /> In use
                    </span>
                  ) : (
                    <div className="flex items-center gap-3 text-[11.5px]">
                      <button
                        type="button"
                        onClick={() =>
                          void onUpdateSettings({ themePreset: 'custom', customTheme: { ...resolveThemeColors(settings) } })
                        }
                        className="text-slate-400 hover:text-white"
                        title="Replaces your custom palette with the colours in use now, ready to adjust"
                      >
                        Start from current theme
                      </button>
                      <button
                        type="button"
                        onClick={() => applyPreset('custom')}
                        className="text-brand-300 hover:text-brand-200"
                      >
                        Use this palette
                      </button>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-3 p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08]">
                  {(
                    [
                      ['accent', 'Primary Accent'],
                      ['accentSecondary', 'Secondary Accent'],
                      ['bgBase', 'Canvas Base'],
                      ['sidebarBg', 'Sidebars'],
                      ['surfaceBg', 'Cards & Composer'],
                      ['textPrimary', 'Primary Text'],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex items-center justify-between gap-2 text-[12px] text-slate-300">
                      <span>{label}</span>
                      <input
                        type="color"
                        value={settings.customTheme[key]}
                        onChange={(e) =>
                          void onUpdateSettings({
                            themePreset: 'custom',
                            customTheme: {
                              ...settings.customTheme,
                              [key]: e.target.value,
                            },
                          })
                        }
                        className="w-8 h-6 rounded border border-white/20 bg-transparent cursor-pointer"
                      />
                    </label>
                  ))}
                </div>
              </section>

              {/* Backgrounds & Custom Wallpaper */}
              <section className="space-y-3">
                <h3 className="text-[12px] uppercase tracking-wider text-slate-400 font-semibold">
                  Background
                </h3>
                <div className="grid grid-cols-5 gap-2">
                  {BACKDROPS.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => void onUpdateSettings({ backdropStyle: b.id })}
                      className={`p-2.5 rounded-lg border text-left transition-all ${
                        settings.backdropStyle === b.id
                          ? 'border-brand-400 bg-white/[0.09]'
                          : 'border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06]'
                      }`}
                    >
                      <div className="font-medium text-[12px] text-white">{b.label}</div>
                      <div className="text-[10.5px] text-slate-400 mt-0.5">{b.desc}</div>
                    </button>
                  ))}
                </div>

                <div className="flex items-center justify-between p-3 rounded-xl bg-white/[0.03] border border-white/[0.08]">
                  <div className="min-w-0 pr-3">
                    <div className="text-[12.5px] font-medium text-white flex items-center gap-1.5">
                      <ImageIcon className="w-4 h-4 text-brand-400" />
                      <span>Custom Wallpaper</span>
                    </div>
                    <div className="text-[11px] text-slate-400 truncate mt-0.5">
                      {settings.wallpaperPath || 'Nothing selected — pick an image (PNG/JPG/WebP/GIF) or video (MP4/WebM) from your PC'}
                    </div>
                    {wallpaperUnavailable && (
                      <div className="text-[11px] text-amber-300 mt-0.5">
                        This file is missing or can&apos;t be played, so the theme background is showing.
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void onPickWallpaper()}
                      style={{ backgroundColor: 'var(--accent)' }}
                      className="px-3 py-1.5 rounded-lg text-[12px] font-semibold text-primary-foreground hover:opacity-90"
                    >
                      Choose File...
                    </button>
                    {settings.wallpaperPath && (
                      <button
                        type="button"
                        onClick={() =>
                          void onUpdateSettings({ wallpaperPath: undefined, backdropStyle: 'aurora-mesh' })
                        }
                        className="p-1.5 rounded-lg bg-white/[0.07] hover:bg-rose-500/20 text-slate-300 hover:text-rose-300"
                        title="Clear wallpaper"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Wallpaper Brightness */}
                <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] text-[12px]">
                  <label className="block space-y-1.5">
                    <div className="flex justify-between text-slate-300">
                      <span>Wallpaper Brightness</span>
                      <span className="font-mono">{Math.round(settings.wallpaperOpacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0.15}
                      max={1}
                      step={0.05}
                      value={settings.wallpaperOpacity}
                      onChange={(e) => void onUpdateSettings({ wallpaperOpacity: Number(e.target.value) })}
                      className="w-full"
                    />
                  </label>
                </div>

              </section>

              <DotAvatarCard />

              {/* Window & System Tray (Windows opt-in) */}
              <section className="space-y-2.5">
                <h3 className="text-[12px] uppercase tracking-wider text-slate-400 font-semibold">
                  Window &amp; System Tray
                </h3>
                <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold text-white text-[13px]">
                      Keep running in tray (Windows)
                    </div>
                    <p className="text-[11.5px] text-slate-400">
                      Closing the window hides Chud Code to the Windows system tray so local agents and remote
                      sessions keep running. Use Quit from the tray menu to exit completely.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Keep running in tray (Windows)"
                    aria-checked={settings.keepRunningInTray === true}
                    onClick={() =>
                      void onUpdateSettings({ keepRunningInTray: settings.keepRunningInTray !== true })
                    }
                    style={settings.keepRunningInTray === true ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      settings.keepRunningInTray === true ? '' : 'bg-white/[0.14]'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        settings.keepRunningInTray === true ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              </section>
            </>
          )}

          {tab === 'clis' && (
            <div className="space-y-4">
              {/* Import Local Chats (Claude, GPT, Gemini) */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-white text-[13px]">Import Local Chats</div>
                  <p className="text-[11.5px] text-slate-400">
                    Scan local <b>Claude Code</b>, <b>GPT (Codex)</b>, and <b>Gemini</b> (Antigravity / Gemini CLI) transcripts and import projects, threads, and sub-sessions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenImportClaude}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/25 text-[12px] font-medium text-amber-200 shrink-0 transition-colors"
                >
                  <Download className="w-3.5 h-3.5 text-amber-300" />
                  <span>Import Chats</span>
                </button>
              </div>

              <ClaudeAccountsCard settings={settings} />

              {/* Name Claude Code reports for this app (CLAUDE_CODE_ENTRYPOINT, see shared/claudeAppLabel.ts) */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-white text-[13px]">Identify Claude sessions as Chud Code</div>
                  <p className="text-[11.5px] text-slate-400">
                    Claude Code reports these sessions as <code className="font-mono">chud-code</code> instead of{' '}
                    <code className="font-mono">sdk-cli</code>, which made the 5-hour limit last about twice as long in
                    testing, and Claude Code&apos;s Artifact tool is left out. Anthropic hasn&apos;t said whether apps may set
                    this; turn it off if Claude usage starts failing. Applies to Claude processes started after the change.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Identify Claude sessions as Chud Code"
                  aria-checked={settings.claudeAppLabel !== false}
                  onClick={() => void onUpdateSettings({ claudeAppLabel: settings.claudeAppLabel === false })}
                  style={settings.claudeAppLabel !== false ? { backgroundColor: 'var(--accent)' } : undefined}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    settings.claudeAppLabel !== false ? '' : 'bg-white/[0.14]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      settings.claudeAppLabel !== false ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* Lean start_session children (shared/leanChild.ts) */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-white text-[13px]">Lean sub-sessions: skip bundled skills and claude.ai connectors</div>
                  <p className="text-[11.5px] text-slate-400">
                    Sessions another session started leave out Claude Code&apos;s bundled skills list and the claude.ai
                    connectors (about 3-6k tokens on every request). Your own chats are unchanged. Applies from the
                    next turn.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Lean sub-sessions"
                  aria-checked={settings.leanSubSessions !== false}
                  onClick={() => void onUpdateSettings({ leanSubSessions: settings.leanSubSessions === false })}
                  style={settings.leanSubSessions !== false ? { backgroundColor: 'var(--accent)' } : undefined}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    settings.leanSubSessions !== false ? '' : 'bg-white/[0.14]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      settings.leanSubSessions !== false ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              {/* In-app cards when a chat finishes while another is open (src/components/FinishedToasts.tsx) */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-white text-[13px]">Show a card when a chat finishes</div>
                  <p className="text-[11.5px] text-slate-400">
                    When a chat you aren&apos;t looking at finishes or needs your input, a card shows in the top-right
                    corner of Chud Code (Projects sidebar mode only; Threads mode surfaces finished chats in the inbox).
                    Only top-level chats get cards, not sub-sessions or subagents.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Show a card when a chat finishes"
                  aria-checked={settings.finishedToasts !== false}
                  onClick={() => void onUpdateSettings({ finishedToasts: settings.finishedToasts === false })}
                  style={settings.finishedToasts !== false ? { backgroundColor: 'var(--accent)' } : undefined}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    settings.finishedToasts !== false ? '' : 'bg-white/[0.14]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      settings.finishedToasts !== false ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>

              <GamingModeCard settings={settings} onUpdateSettings={onUpdateSettings} sessions={sessions} onSelectSession={onSelectSession} />

              {/* Threads Sidebar (T3 Code inbox layout, working shelf & auto-settle) */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold text-white text-[13px]">Sidebar layout</div>
                    <p className="text-[11.5px] text-slate-400">
                      <span className="text-slate-200">Threads</span> keeps chats needing your attention at the top and collapses Working, Snoozed, and Settled shelves below.
                    </p>
                  </div>
                  <div className="flex shrink-0 rounded-lg bg-white/[0.05] p-0.5 border border-white/[0.08] text-[12px]">
                    <button
                      type="button"
                      onClick={() => void onUpdateSettings({ sidebarMode: 'threads' })}
                      style={(settings.sidebarMode ?? 'threads') === 'threads' ? { backgroundColor: 'var(--accent)' } : undefined}
                      className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                        (settings.sidebarMode ?? 'threads') === 'threads'
                          ? 'text-primary-foreground'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      Threads
                    </button>
                    <button
                      type="button"
                      onClick={() => void onUpdateSettings({ sidebarMode: 'projects' })}
                      style={settings.sidebarMode === 'projects' ? { backgroundColor: 'var(--accent)' } : undefined}
                      className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                        settings.sidebarMode === 'projects'
                          ? 'text-primary-foreground'
                          : 'text-slate-300 hover:text-white'
                      }`}
                    >
                      Projects
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 pt-2 border-t border-white/[0.06]">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-medium text-white text-[12.5px]">Working section</div>
                    <p className="text-[11.5px] text-slate-400">
                      Collapse actively running unpinned threads into a Working shelf at the bottom and pop them back to the top of Active when they finish, fail, or need input.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Working section"
                    aria-checked={settings.workingShelfEnabled !== false}
                    onClick={() =>
                      void onUpdateSettings({ workingShelfEnabled: settings.workingShelfEnabled === false })
                    }
                    style={settings.workingShelfEnabled !== false ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      settings.workingShelfEnabled !== false ? '' : 'bg-white/[0.14]'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        settings.workingShelfEnabled !== false ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-4 pt-2 border-t border-white/[0.06]">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-medium text-white text-[12.5px]">Thread details · Show Git actions</div>
                    <p className="text-[11.5px] text-slate-400">
                      Show the compact branch, clean/dirty, commit, push, and Pull Request actions row on the floating Environment card. You can also toggle it from the card&apos;s right-click menu.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Show Git actions"
                    aria-checked={settings.showGitActions !== false}
                    onClick={() =>
                      void onUpdateSettings({ showGitActions: settings.showGitActions === false })
                    }
                    style={settings.showGitActions !== false ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      settings.showGitActions !== false ? '' : 'bg-white/[0.14]'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        settings.showGitActions !== false ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-4 pt-2 border-t border-white/[0.06]">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-medium text-white text-[12.5px]">Auto-settle inactive threads</div>
                    <p className="text-[11.5px] text-slate-400">
                      Automatically move idle, unpinned threads to the Settled shelf after this many days of inactivity.
                    </p>
                  </div>
                  <select
                    value={settings.autoSettleAfterDays === null ? 'off' : String(settings.autoSettleAfterDays ?? 7)}
                    onChange={(e) => {
                      const v = e.target.value;
                      void onUpdateSettings({ autoSettleAfterDays: v === 'off' ? null : Number(v) });
                    }}
                    className="bg-popover border border-white/15 rounded-md px-2.5 py-1 text-[12px] text-slate-100 focus:outline-none"
                  >
                    <option value="off">Off</option>
                    <option value="3">3 days</option>
                    <option value="7">7 days</option>
                    <option value="14">14 days</option>
                    <option value="30">30 days</option>
                  </select>
                </div>
              </div>

              <GeminiMcpShareCard settings={settings} onUpdateSettings={onUpdateSettings} />

              <CodexSettingsSection />

              <VoiceDictationCard settings={settings} onUpdateSettings={onUpdateSettings} />

              {/* Auto-resume after a usage-limit reset */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2.5">
                {(
                  [
                    {
                      key: 'autoResumeAfterLimit',
                      label: 'Auto-resume after usage-limit reset',
                      hint: 'Claude and GPT sessions stopped by a limit continue on their own once it resets.',
                      on: settings.autoResumeAfterLimit !== false,
                      disabled: false,
                    },
                    {
                      key: 'autoResumeWeeklyLimit',
                      label: 'Also for the weekly limit',
                      hint: 'Wait out the weekly limit too.',
                      on: settings.autoResumeWeeklyLimit === true,
                      disabled: settings.autoResumeAfterLimit === false,
                    },
                  ] as const
                ).map((row) => (
                  <div
                    key={row.key}
                    className={`flex items-center justify-between gap-4 ${row.disabled ? 'opacity-50' : ''}`}
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-semibold text-white text-[13px]">{row.label}</div>
                      <p className="text-[11.5px] text-slate-400">{row.hint}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label={row.label}
                      aria-checked={row.on}
                      disabled={row.disabled}
                      onClick={() => void onUpdateSettings({ [row.key]: !row.on })}
                      style={row.on ? { backgroundColor: 'var(--accent)' } : undefined}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        row.on ? '' : 'bg-white/[0.14]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                          row.on ? 'translate-x-5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                ))}
              </div>

              {/* Rate-Limit Auto-Handoff */}
              <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold text-white text-[13px]">Rate-Limit Auto-Handoff</div>
                    <p className="text-[11.5px] text-slate-400">
                      Automatically package git state + recent turns and continue in another available CLI when a provider hits a usage or rate limit.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(settings.autoHandoffOnRateLimit)}
                    onClick={() =>
                      void onUpdateSettings({
                        autoHandoffOnRateLimit: !settings.autoHandoffOnRateLimit,
                      })
                    }
                    style={
                      settings.autoHandoffOnRateLimit
                        ? { backgroundColor: 'var(--accent)' }
                        : undefined
                    }
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      settings.autoHandoffOnRateLimit ? '' : 'bg-white/[0.14]'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        settings.autoHandoffOnRateLimit ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                <label className="flex items-center justify-between gap-3 pt-1 text-[12px]">
                  <span className="text-slate-300">Preferred fallback provider</span>
                  <select
                    value={settings.autoHandoffFallbackProvider || ''}
                    onChange={(e) =>
                      void onUpdateSettings({
                        autoHandoffFallbackProvider: (e.target.value || undefined) as
                          | 'claude'
                          | 'antigravity'
                          | 'gemini'
                          | 'ollama'
                          | undefined,
                      })
                    }
                    className="bg-white/[0.06] border border-white/10 rounded-md px-2.5 py-1 text-[12px] text-white"
                  >
                    <option value="" className="bg-popover">Auto (best available)</option>
                    {(
                      [
                        ['antigravity', 'Gemini 4 Neon (Antigravity)'],
                        ['claude', 'Claude Sonnet'],
                        ['ollama', 'Local Qwen'],
                        ['gemini', 'Gemini CLI'],
                      ] as const
                    )
                      .filter(([p]) => p === settings.autoHandoffFallbackProvider || isProviderOffered(providerStatuses, p))
                      .map(([p, label]) => (
                        <option key={p} value={p} className="bg-popover">
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>

              <div className="flex items-center justify-between gap-3">
                <p className="text-[11.5px] text-slate-400">
                  Installed CLIs and local usage history are detected automatically on launch and when you return to this window.
                </p>
                <button
                  type="button"
                  onClick={() => void onRefreshProviders()}
                  className="px-3 py-1.5 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-[12px] text-white shrink-0"
                >
                  Re-scan CLIs
                </button>
              </div>

              {providerStatuses.map((p) => {
                const isOllama = p.provider === 'ollama';
                const installBusy = cliSetupBusy === `${p.provider}:install`;
                const loginBusy = cliSetupBusy === `${p.provider}:login`;
                const note = cliSetupNote?.provider === p.provider ? cliSetupNote : null;
                return (
                <div
                  key={p.provider}
                  className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          !p.available
                            ? 'bg-rose-400'
                            : !p.connection || p.connection.state === 'connected'
                              ? 'bg-emerald-400'
                              : 'bg-amber-400'
                        }`}
                      />
                      <span className="font-semibold text-white truncate">{p.label}</span>
                      {p.version && (
                        <span className="text-[11px] font-mono text-slate-400 truncate">{p.version}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {!p.available ? (
                        <button
                          type="button"
                          disabled={installBusy}
                          onClick={() => void handleOpenProviderSetup(p.provider, 'install')}
                          style={{ backgroundColor: 'var(--accent)' }}
                          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11.5px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-60 transition-opacity"
                        >
                          {isOllama ? (
                            <ExternalLink className="w-3 h-3" />
                          ) : (
                            <Terminal className="w-3 h-3" />
                          )}
                          <span>
                            {installBusy
                              ? 'Opening…'
                              : isOllama
                                ? 'Download Ollama'
                                : 'Install & Connect'}
                          </span>
                        </button>
                      ) : !isOllama ? (
                        <button
                          type="button"
                          disabled={loginBusy}
                          onClick={() => void handleOpenProviderSetup(p.provider, 'login')}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.13] border border-white/10 text-[11.5px] text-slate-200 disabled:opacity-60 transition-colors"
                        >
                          <Terminal className="w-3 h-3" />
                          <span>{loginBusy ? 'Opening…' : 'Sign in'}</span>
                        </button>
                      ) : null}
                      <span className="text-[11px] text-slate-400" title={p.connection?.message}>
                        {providerConnectionLabel(p)}
                      </span>
                    </div>
                  </div>

                  {p.path ? (
                    <div className="text-[11px] font-mono text-slate-400">{p.path}</div>
                  ) : (
                    <div className="text-[11px] text-slate-400">
                      Manual command:{' '}
                      <span className="font-mono text-slate-300 select-all">{p.installHint}</span>
                    </div>
                  )}

                  {note && (
                    <div
                      className={`text-[11.5px] px-2.5 py-1.5 rounded-md border ${
                        note.isError
                          ? 'bg-rose-500/15 border-rose-500/30 text-rose-200'
                          : 'bg-emerald-500/10 border-emerald-400/25 text-emerald-100'
                      }`}
                    >
                      {note.text}
                    </div>
                  )}

                  <label className="block space-y-1 pt-1">
                    <span className="text-[11px] text-slate-400">Optional custom executable path</span>
                    <input
                      value={settings.customCliPaths[p.provider] || ''}
                      onChange={(e) =>
                        void onUpdateSettings({
                          customCliPaths: {
                            ...settings.customCliPaths,
                            [p.provider]: e.target.value,
                          },
                        })
                      }
                      placeholder="Leave blank to auto-detect"
                      className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600"
                    />
                  </label>
                  {p.provider === 'ollama' && (
                    <label className="block space-y-1 pt-1">
                      <span className="text-[11px] text-slate-400">Backend</span>
                      <select
                        value={settings.localQwenBackend !== 'ollama' ? 'openai' : 'ollama'}
                        onChange={(e) =>
                          void onUpdateSettings({
                            localQwenBackend: e.target.value === 'openai' ? 'openai' : 'ollama',
                          }).then(() => onRefreshProviders())
                        }
                        className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] text-white"
                      >
                        <option value="ollama" className="bg-popover">Ollama</option>
                        <option value="openai" className="bg-popover">OpenAI-compatible (Unsloth Studio, LM Studio)</option>
                      </select>
                    </label>
                  )}
                  {p.provider === 'ollama' && settings.localQwenBackend !== 'ollama' && (
                    <div className="space-y-1 pt-1">
                      <label className="block space-y-1">
                        <span className="text-[11px] text-slate-400">Server base URL</span>
                        <input
                          value={settings.openaiBaseUrl ?? 'http://127.0.0.1:8888/v1'}
                          onChange={(e) => void onUpdateSettings({ openaiBaseUrl: e.target.value })}
                          placeholder="http://127.0.0.1:8888/v1"
                          className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[11px] text-slate-400">API key file</span>
                        <input
                          value={settings.openaiKeyFile ?? '~/.claude/local-llm/studio-api-key.txt'}
                          onChange={(e) => void onUpdateSettings({ openaiKeyFile: e.target.value })}
                          className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-[11px] text-slate-400">or API key environment variable (optional, wins over the file)</span>
                        <input
                          value={settings.openaiKeyEnv ?? ''}
                          onChange={(e) => void onUpdateSettings({ openaiKeyEnv: e.target.value })}
                          placeholder="e.g. UNSLOTH_API_KEY"
                          className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600"
                        />
                      </label>
                      <p className="text-[11px] text-slate-500">
                        API key: {providerStatuses.find((s) => s.provider === 'ollama')?.keyFound ? 'found' : 'not found'} (the key itself is never shown or saved).
                        Messages go straight to the server, like its own chat window. The first message after the server unloads its model can take about a minute while it loads.
                      </p>
                    </div>
                  )}
                  {p.provider === 'ollama' && settings.localQwenBackend === 'ollama' && (
                    <label className="block space-y-1 pt-1">
                      <span className="text-[11px] text-slate-400">Local Ollama server URL</span>
                      <input
                        value={settings.ollamaBaseUrl || 'http://127.0.0.1:11434'}
                        onChange={(e) =>
                          void onUpdateSettings({
                            ollamaBaseUrl: e.target.value,
                          })
                        }
                        placeholder="http://127.0.0.1:11434"
                        className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600"
                      />
                    </label>
                  )}
                </div>
                );
              })}
            </div>
          )}

          {tab === 'discord' && (
            <div className="space-y-4">
              {/* Master Toggle + Live Connection Pill */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-white text-[13.5px]">
                      Discord Rich Presence
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] border ${
                        rpcStatus?.state === 'connected'
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                          : rpcStatus?.state === 'waiting'
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                            : 'bg-white/[0.05] text-slate-400 border-white/10'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          rpcStatus?.state === 'connected'
                            ? 'bg-emerald-400'
                            : rpcStatus?.state === 'waiting'
                              ? 'bg-amber-400 animate-pulse'
                              : 'bg-slate-500'
                        }`}
                      />
                      <span>{rpcStatus?.message || (rpcCfg.enabled ? 'Checking...' : 'Disabled')}</span>
                    </span>
                  </div>
                  <p className="text-[11.5px] text-slate-400">
                    Connects to your Discord desktop app over Windows IPC pipe.
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={rpcCfg.enabled}
                    onClick={() => updateRpc({ enabled: !rpcCfg.enabled })}
                    style={rpcCfg.enabled ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      rpcCfg.enabled ? '' : 'bg-white/[0.15]'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        rpcCfg.enabled ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Live Discord Card Preview */}
              <div className="p-3.5 rounded-xl bg-[#111214] border border-white/[0.09] space-y-2">
                <div className="text-[10.5px] uppercase tracking-wider font-semibold text-slate-400">
                  Live Discord Profile Preview
                </div>
                <div className="flex items-center gap-3.5">
                  <div className="w-14 h-14 rounded-xl bg-[#1e1f22] border border-white/10 flex items-center justify-center overflow-hidden shrink-0">
                    <img src="./logo.png" alt="Chud Code" className="w-11 h-11 object-contain" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-[13px] font-semibold text-white truncate">Chud Code</div>
                    <div className="text-[12px] text-slate-300 truncate">
                      {rpcStatus?.preview.details || 'Working on my-project'}
                    </div>
                    <div className="text-[12px] text-slate-400 truncate">
                      {rpcStatus?.preview.state || 'Gemini 4 Neon High · 129K tok'}
                    </div>
                    <div className="text-[11px] font-mono text-emerald-400/90">00:42 elapsed</div>
                  </div>
                </div>
              </div>

              {/* Display & Privacy Toggles */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2.5">
                <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                  What to show on Discord
                </div>
                {(
                  [
                    [
                      'showProjectName',
                      'Show active project display name',
                      'Uses your custom Chud Code project name (shows "Private project" if not renamed)',
                    ],
                    ['showLiveActivity', 'Show live tool activity', 'e.g. Running commands, Writing code, Searching codebase'],
                    ['showModel', 'Show active model & effort', 'e.g. Claude Opus 5.6 Max, Gemini 4 Neon XHigh, GPT-6.3-Astra High'],
                    ['showTokens', 'Show session token count', 'e.g. 129K tok alongside the model'],
                  ] as const
                ).map(([key, label, desc]) => (
                  <div key={key} className="flex items-center justify-between gap-3 py-1">
                    <div>
                      <div className="text-[12.5px] text-slate-200">{label}</div>
                      <div className="text-[11px] text-slate-500">{desc}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rpcCfg[key]}
                      onClick={() => updateRpc({ [key]: !rpcCfg[key] })}
                      style={rpcCfg[key] ? { backgroundColor: 'var(--accent)' } : undefined}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        rpcCfg[key] ? '' : 'bg-white/[0.15]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                          rpcCfg[key] ? 'translate-x-5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'remote' && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-[13.5px] font-semibold text-white">ChatGPT Dot local control</div>
                    <p className="text-[12px] text-slate-400 leading-relaxed">Allow a trusted local client under your Windows account to list projects and threads, create new Claude/Gemini threads in Auto and GPT threads in Full Access, and send or queue messages. GPT Full Access permits unrestricted filesystem access and no approval prompts. No LAN or internet access. Existing threads are unchanged; turning this off revokes local control.</p>
                  </div>
                  <button type="button" role="switch" aria-label="ChatGPT Dot local control" aria-checked={settings.raidenControlEnabled === true && settings.raidenPreferredPermissions === true}
                    onClick={() => {
                      const on = settings.raidenControlEnabled === true && settings.raidenPreferredPermissions === true;
                      if (on || window.confirm('Enable ChatGPT Dot local control? New Claude and Gemini threads will use Auto, and new GPT threads will use Full Access (unrestricted filesystem access and no approval prompts). Messages can use your model allowance.')) {
                        void onUpdateSettings({
                          raidenControlEnabled: !on,
                          raidenPreferredPermissions: !on,
                          ...(on ? { raidenRoadmapTaskStartEnabled: false } : {}),
                        });
                      }
                    }}
                    style={settings.raidenControlEnabled && settings.raidenPreferredPermissions ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={"relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors " + (settings.raidenControlEnabled && settings.raidenPreferredPermissions ? '' : 'bg-white/[0.15]')}>
                    <span className={"inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform " + (settings.raidenControlEnabled && settings.raidenPreferredPermissions ? 'translate-x-6' : 'translate-x-1')} />
                  </button>
                </div>

                <div className="border-t border-white/[0.06] pt-3 flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="text-[12.5px] font-semibold text-white">Allow starting dashboard roadmap tasks</div>
                    <p className="text-[12px] text-slate-400 leading-relaxed">Separate opt-in allowing your authenticated Dot to start a specific existing dashboard roadmap task by exact project ID, task ID, model, and effort when you expressly authorize it. Uses the normal dashboard start path (honoring dependencies, conflicts, PC resource limits, schedule windows, quota, open decisions, and approval boundaries). No force starts, permission changes, or PM gate bypasses. Every request is audited.</p>
                  </div>
                  {(() => {
                    const bridgeOn = settings.raidenControlEnabled === true && settings.raidenPreferredPermissions === true;
                    const taskStartOn = bridgeOn && settings.raidenRoadmapTaskStartEnabled === true;
                    return (
                      <button
                        type="button"
                        role="switch"
                        aria-label="Allow starting dashboard roadmap tasks"
                        aria-checked={taskStartOn}
                        disabled={!bridgeOn}
                        onClick={() => {
                          if (!bridgeOn) return;
                          if (
                            taskStartOn ||
                            window.confirm(
                              'Allow ChatGPT Dot to start specific existing dashboard roadmap tasks? Requests require exact project ID, task ID, model, and effort, use the normal dashboard start path (no force starts or confirmation overrides), and can start agent work using your model allowance. Every request is logged and auditable.'
                            )
                          ) {
                            void onUpdateSettings({ raidenRoadmapTaskStartEnabled: !taskStartOn });
                          }
                        }}
                        style={taskStartOn ? { backgroundColor: 'var(--accent)' } : undefined}
                        className={
                          'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ' +
                          (taskStartOn ? '' : 'bg-white/[0.15]') +
                          (!bridgeOn ? ' opacity-40 cursor-not-allowed' : '')
                        }
                      >
                        <span
                          className={
                            'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ' +
                            (taskStartOn ? 'translate-x-6' : 'translate-x-1')
                          }
                        />
                      </button>
                    );
                  })()}
                </div>
              </div>
              {/* Master Toggle Card */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-white">
                        Chud Connect Remote
                      </span>
                      <span
                        className={`text-[10.5px] px-2 py-0.5 rounded-full border font-medium ${
                          remoteStatus?.enabled && remoteStatus?.connect?.synced
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                            : remoteStatus?.enabled && remoteStatus?.running
                              ? 'bg-brand-500/15 text-brand-300 border-brand-400/30'
                              : 'bg-white/[0.06] text-slate-400 border-white/[0.1]'
                        }`}
                      >
                        {!remoteCfg.enabled
                          ? 'Off'
                          : remoteStatus?.connect?.synced
                            ? 'Online · Synced'
                            : remoteStatus?.tunnelState === 'starting'
                              ? 'Starting tunnel…'
                              : remoteStatus?.tunnelState === 'missing_binary'
                                ? 'Install cloudflared'
                                : remoteStatus?.connect?.signedIn
                                  ? 'Connecting…'
                                  : 'Sign in below'}
                      </span>
                    </div>
                    <p className="text-[12px] text-slate-400 leading-relaxed">
                      Control Chud Code from your phone through your Chud Code Account. Zero ports or tunnels open when off.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={remoteCfg.enabled}
                    onClick={() =>
                      updateRemote({
                        enabled: !remoteCfg.enabled,
                        mode: 'tunnel',
                        tunnelProvider: 'cloudflared',
                      })
                    }
                    style={remoteCfg.enabled ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                      remoteCfg.enabled ? '' : 'bg-white/[0.15]'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                        remoteCfg.enabled ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>

                {remoteCfg.enabled &&
                  (remoteStatus?.tunnelState === 'missing_binary' ||
                    remoteStatus?.tunnelState === 'error') &&
                  remoteStatus.tunnelMessage && (
                    <div className="rounded-lg px-3 py-2 text-[12px] border bg-amber-500/10 border-amber-400/30 text-amber-200 space-y-2">
                      <div>{remoteStatus.tunnelMessage}</div>
                      {remoteStatus.tunnelState === 'missing_binary' && (
                        <div className="flex items-center gap-2">
                          <code className="flex-1 bg-black/40 rounded px-2 py-1 text-[11px] font-mono text-slate-200">
                            winget install Cloudflare.cloudflared
                          </code>
                          <button
                            type="button"
                            onClick={() =>
                              copyText('install-tunnel', 'winget install Cloudflare.cloudflared')
                            }
                            className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-[11px] text-white shrink-0"
                          >
                            {copiedField === 'install-tunnel' ? 'Copied' : 'Copy'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void window.commandDeck.openExternalUrl(
                                'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
                              )
                            }
                            className="px-2 py-1 rounded bg-brand-500/20 hover:bg-brand-500/30 border border-brand-400/30 text-[11px] text-brand-200 shrink-0"
                          >
                            Download
                          </button>
                        </div>
                      )}
                    </div>
                  )}
              </div>

              {/* Native Chud Code Account (Chud Connect) */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[12.5px] font-semibold text-white">
                      Chud Code Account
                    </span>
                    {remoteStatus?.connect?.signedIn && (
                      <span
                        className={`text-[10.5px] px-2 py-0.5 rounded-full border font-medium ${
                          remoteStatus.connect.synced
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                            : 'bg-brand-500/15 text-brand-300 border-brand-400/30'
                        }`}
                      >
                        {remoteStatus.connect.synced ? 'Linked & Online' : 'Signed in'}
                      </span>
                    )}
                  </div>
                  {!remoteStatus?.connect?.signedIn && (
                    <button
                      type="button"
                      onClick={() => setShowCustomServer((v) => !v)}
                      className="text-[11px] text-slate-400 hover:text-slate-200"
                    >
                      {showCustomServer ? 'Hide server' : 'Custom server'}
                    </button>
                  )}
                </div>

                {remoteStatus?.connect?.signedIn ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-3 rounded-lg bg-black/30 border border-white/[0.08] px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-[12.5px] font-medium text-white truncate">
                          <span className="truncate">
                            {remoteStatus.connect.displayName || remoteStatus.connect.userEmail}
                            {remoteStatus.connect.machineName
                              ? ` · ${remoteStatus.connect.machineName}`
                              : ''}
                          </span>
                          {remoteStatus.connect.totpEnabled && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/30 text-[10px] text-emerald-300 shrink-0">
                              <ShieldCheck className="w-3 h-3" />
                              2FA
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate">
                          {remoteStatus.connect.userEmail} · {remoteStatus.connect.serverUrl}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!remoteStatus.connect.totpEnabled ? (
                          <button
                            type="button"
                            disabled={connectBusy}
                            onClick={() => {
                              setTwoFaEnableOpen((v) => !v);
                              setTwoFaEnablePassword('');
                              setConnectErr(null);
                              setTwoFaRecoveryCodes(null);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-[11.5px] text-emerald-200 flex items-center gap-1"
                          >
                            <ShieldCheck className="w-3 h-3" />
                            <span>{twoFaEnableOpen ? 'Cancel' : 'Enable 2FA'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setTwoFaDisableOpen((v) => !v);
                              setConnectErr(null);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[11.5px] text-slate-300"
                          >
                            {twoFaDisableOpen ? 'Cancel' : 'Disable 2FA'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={connectBusy}
                          onClick={async () => {
                            setConnectBusy(true);
                            try {
                              const next = await window.commandDeck.connectSyncNow();
                              setRemoteStatus(next);
                            } finally {
                              setConnectBusy(false);
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg bg-white/[0.08] hover:bg-white/[0.15] text-[11.5px] text-slate-200 flex items-center gap-1"
                        >
                          <RefreshCw className={`w-3 h-3 ${connectBusy ? 'animate-spin' : ''}`} />
                          <span>Sync</span>
                        </button>
                        <button
                          type="button"
                          disabled={connectBusy}
                          onClick={async () => {
                            setConnectBusy(true);
                            setTwoFaSetup(null);
                            setTwoFaRecoveryCodes(null);
                            setTwoFaDisableOpen(false);
                            try {
                              const next = await window.commandDeck.connectLogout();
                              setRemoteStatus(next);
                            } finally {
                              setConnectBusy(false);
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-[11.5px] text-rose-200"
                        >
                          Sign Out
                        </button>
                      </div>
                    </div>

                    {twoFaEnableOpen && !twoFaSetup && !remoteStatus.connect.totpEnabled && (
                      <div className="rounded-xl bg-black/35 border border-emerald-400/25 p-3 space-y-2">
                        <div className="text-[11.5px] text-slate-300">
                          Confirm your account password to set up 2FA:
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="password"
                            value={twoFaEnablePassword}
                            onChange={(e) => setTwoFaEnablePassword(e.target.value)}
                            placeholder="Password"
                            className="flex-1 min-w-[160px] bg-black/50 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white"
                          />
                          <button
                            type="button"
                            disabled={connectBusy || !twoFaEnablePassword}
                            onClick={async () => {
                              setConnectBusy(true);
                              setConnectErr(null);
                              try {
                                const res = await window.commandDeck.connectSetup2fa(twoFaEnablePassword);
                                if (!res.ok || !res.secret || !res.otpauthUri) {
                                  setConnectErr(res.error || 'Failed to start 2FA setup');
                                } else {
                                  setTwoFaSetup({
                                    secret: res.secret,
                                    otpauthUri: res.otpauthUri,
                                    qrDataUrl: res.qrDataUrl,
                                  });
                                  setTwoFaVerifyCode('');
                                  setTwoFaEnableOpen(false);
                                  setTwoFaEnablePassword('');
                                }
                              } finally {
                                setConnectBusy(false);
                              }
                            }}
                            className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-[12px] text-emerald-200 disabled:opacity-40"
                          >
                            Continue
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="flex items-center gap-2 text-[11.5px]">
                      <button
                        type="button"
                        disabled={connectBusy}
                        onClick={async () => {
                          setConnectBusy(true);
                          setRevokeMsg(null);
                          setConnectErr(null);
                          try {
                            const res = await window.commandDeck.connectRevokeOtherSessions();
                            if (!res.ok) setConnectErr(res.error || 'Failed to sign out other devices');
                            else
                              setRevokeMsg(
                                res.revoked
                                  ? `Signed out ${res.revoked} other device${res.revoked === 1 ? '' : 's'}.`
                                  : 'No other devices were signed in.'
                              );
                          } finally {
                            setConnectBusy(false);
                          }
                        }}
                        className="text-amber-300/90 hover:text-amber-200"
                        title="Ends every other Chud Connect sign-in for this account. Paired phones must sign in again."
                      >
                        Sign out all other devices
                      </button>
                      {revokeMsg && <span className="text-slate-400">{revokeMsg}</span>}
                    </div>

                    {connectErr && (
                      <div className="rounded-lg bg-rose-500/10 border border-rose-400/30 px-3 py-2 text-[11.5px] text-rose-200">
                        {connectErr}
                      </div>
                    )}

                    {/* 2FA Enrollment Drawer (Scan QR in Apple Passwords / Google Auth / 1Password) */}
                    {twoFaSetup && (
                      <div className="rounded-xl bg-black/40 border border-emerald-400/30 p-3.5 flex flex-col sm:flex-row gap-3.5 items-center sm:items-start">
                        {twoFaSetup.qrDataUrl && (
                          <div className="shrink-0 p-1.5 rounded-lg bg-[#0f131c] border border-white/15">
                            <img
                              src={twoFaSetup.qrDataUrl}
                              alt="2FA Authenticator QR"
                              className="w-[144px] h-[144px] rounded"
                            />
                          </div>
                        )}
                        <div className="flex-1 min-w-0 w-full space-y-2.5">
                          <div>
                            <div className="text-[12.5px] font-semibold text-white">
                              Scan with Authenticator App
                            </div>
                            <p className="text-[11.5px] text-slate-400 mt-0.5">
                              Scan this QR with <span className="text-slate-200">iPhone Camera / Apple Passwords</span>, Google Authenticator, 1Password, or Authy, then enter the 6-digit code below.
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <code className="flex-1 truncate bg-black/50 border border-white/10 rounded px-2 py-1 text-[11px] font-mono text-slate-300">
                              {twoFaSetup.secret}
                            </code>
                            <button
                              type="button"
                              onClick={() => copyText('2fa-secret', twoFaSetup.secret)}
                              className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-[11px] text-slate-200 shrink-0"
                            >
                              {copiedField === '2fa-secret' ? 'Copied' : 'Copy Key'}
                            </button>
                          </div>
                          <div className="flex items-center gap-2">
                            <input
                              value={twoFaVerifyCode}
                              onChange={(e) => setTwoFaVerifyCode(e.target.value)}
                              placeholder="6-digit code"
                              maxLength={8}
                              className="w-32 bg-black/50 border border-white/15 rounded-lg px-2.5 py-1.5 text-[13px] font-mono tracking-widest text-white focus:outline-none focus:border-emerald-400"
                            />
                            <button
                              type="button"
                              disabled={connectBusy || twoFaVerifyCode.replace(/\s+/g, '').length < 6}
                              onClick={async () => {
                                setConnectBusy(true);
                                setConnectErr(null);
                                try {
                                  const res = await window.commandDeck.connectEnable2fa(twoFaVerifyCode);
                                  if (!res.ok) {
                                    setConnectErr(res.error || 'Invalid 6-digit code');
                                  } else {
                                    setTwoFaSetup(null);
                                    setTwoFaVerifyCode('');
                                    setTwoFaRecoveryCodes(res.recoveryCodes || []);
                                    if (res.status) setRemoteStatus(res.status);
                                  }
                                } finally {
                                  setConnectBusy(false);
                                }
                              }}
                              className="px-3 py-1.5 rounded-lg bg-emerald-400 text-slate-950 font-semibold text-[12px] hover:opacity-90 disabled:opacity-40"
                            >
                              Verify & Enable 2FA
                            </button>
                            <button
                              type="button"
                              onClick={() => setTwoFaSetup(null)}
                              className="px-2 py-1.5 text-[11.5px] text-slate-400 hover:text-white"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* One-Time Recovery Codes Banner */}
                    {twoFaRecoveryCodes && twoFaRecoveryCodes.length > 0 && (
                      <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 p-3.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-[12px] font-semibold text-amber-200">
                            Save Your One-Time Recovery Codes (shown once!)
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => copyText('2fa-recovery', twoFaRecoveryCodes.join('\n'))}
                              className="px-2 py-1 rounded bg-amber-400/20 hover:bg-amber-400/30 text-[11px] text-amber-100"
                            >
                              {copiedField === '2fa-recovery' ? 'Copied All' : 'Copy All'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setTwoFaRecoveryCodes(null)}
                              className="px-2 py-1 rounded bg-white/10 text-[11px] text-slate-300"
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[11.5px] text-amber-100">
                          {twoFaRecoveryCodes.map((c) => (
                            <div
                              key={c}
                              className="px-2 py-1 rounded bg-black/40 border border-amber-400/20 text-center select-all"
                            >
                              {c}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Disable 2FA Verification Form */}
                    {twoFaDisableOpen && remoteStatus.connect.totpEnabled && (
                      <div className="rounded-xl bg-black/35 border border-rose-400/25 p-3 space-y-2">
                        <div className="text-[11.5px] text-slate-300">
                          Enter your account password and a current 6-digit 2FA code to disable 2FA:
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="password"
                            value={twoFaDisablePassword}
                            onChange={(e) => setTwoFaDisablePassword(e.target.value)}
                            placeholder="Password"
                            className="flex-1 min-w-[140px] bg-black/50 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white"
                          />
                          <input
                            value={twoFaDisableCode}
                            onChange={(e) => setTwoFaDisableCode(e.target.value)}
                            placeholder="6-digit / recovery code"
                            className="w-40 bg-black/50 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] font-mono text-white"
                          />
                          <button
                            type="button"
                            disabled={connectBusy || !twoFaDisablePassword || !twoFaDisableCode.trim()}
                            onClick={async () => {
                              setConnectBusy(true);
                              setConnectErr(null);
                              try {
                                const res = await window.commandDeck.connectDisable2fa(
                                  twoFaDisablePassword,
                                  twoFaDisableCode
                                );
                                if (!res.ok) {
                                  setConnectErr(res.error || 'Failed to disable 2FA');
                                } else {
                                  setTwoFaDisableOpen(false);
                                  setTwoFaDisablePassword('');
                                  setTwoFaDisableCode('');
                                  if (res.status) setRemoteStatus(res.status);
                                }
                              } finally {
                                setConnectBusy(false);
                              }
                            }}
                            className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/35 text-[12px] text-rose-200 disabled:opacity-40"
                          >
                            Confirm Disable
                          </button>
                        </div>
                      </div>
                    )}

                    {remoteStatus.connect.error && (
                      <div className="rounded-lg bg-amber-500/10 border border-amber-400/30 px-3 py-2 text-[11.5px] text-amber-200">
                        {remoteStatus.connect.error}
                      </div>
                    )}
                  </div>
                ) : connectChallengeToken ? (
                  <div className="space-y-2.5">
                    {connectErr && (
                      <div className="rounded-lg bg-rose-500/10 border border-rose-400/30 px-3 py-2 text-[11.5px] text-rose-200">
                        {connectErr}
                      </div>
                    )}
                    <div className="text-[12px] text-slate-300">
                      Enter the 6-digit 2FA code from your authenticator app (or an 8-character recovery code):
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        autoFocus
                        value={connectLogin2faCode}
                        onChange={(e) => setConnectLogin2faCode(e.target.value)}
                        placeholder="123456"
                        className="w-40 bg-black/40 border border-white/15 rounded-lg px-3 py-1.5 text-[14px] font-mono tracking-widest text-white focus:outline-none focus:border-brand-400"
                      />
                      <button
                        type="button"
                        disabled={connectBusy || !connectLogin2faCode.trim()}
                        onClick={async () => {
                          setConnectBusy(true);
                          setConnectErr(null);
                          try {
                            const res = await window.commandDeck.connectVerify2fa({
                              serverUrl: connectServerUrl.trim(),
                              challengeToken: connectChallengeToken,
                              code: connectLogin2faCode.trim(),
                              machineName: connectMachineName.trim() || undefined,
                            });
                            if (!res.ok) {
                              setConnectErr(res.error || 'Invalid 2FA code');
                            } else {
                              setConnectChallengeToken(null);
                              setConnectLogin2faCode('');
                              setConnectPassword('');
                              if (res.status) setRemoteStatus(res.status);
                            }
                          } finally {
                            setConnectBusy(false);
                          }
                        }}
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="px-3.5 py-1.5 rounded-lg text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-40"
                      >
                        {connectBusy ? 'Verifying…' : 'Verify & Link PC'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConnectChallengeToken(null);
                          setConnectLogin2faCode('');
                          setConnectErr(null);
                        }}
                        className="text-[11.5px] text-slate-400 hover:text-white"
                      >
                        Back
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {connectErr && (
                      <div className="rounded-lg bg-rose-500/10 border border-rose-400/30 px-3 py-2 text-[11.5px] text-rose-200">
                        {connectErr}
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {showCustomServer && (
                        <label className="space-y-1 sm:col-span-2">
                          <span className="text-[11px] text-slate-400">Chud Connect Server URL</span>
                          <input
                            value={connectServerUrl}
                            onChange={(e) => setConnectServerUrl(e.target.value)}
                            placeholder={DEFAULT_CHUD_CONNECT_URL || 'https://chud-connect.<your-subdomain>.workers.dev'}
                            className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                          />
                        </label>
                      )}
                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-400">Email</span>
                        <input
                          type="email"
                          value={connectEmail}
                          onChange={(e) => setConnectEmail(e.target.value)}
                          placeholder="you@example.com"
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-[11px] text-slate-400">Password</span>
                        <input
                          type="password"
                          value={connectPassword}
                          onChange={(e) => setConnectPassword(e.target.value)}
                          placeholder={connectMode === 'register' ? 'Min 8 characters' : '••••••••'}
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                        />
                      </label>
                      {connectMode === 'register' && (
                        <>
                          <label className="space-y-1">
                            <span className="text-[11px] text-slate-400">Display Name</span>
                            <input
                              value={connectDisplayName}
                              onChange={(e) => setConnectDisplayName(e.target.value)}
                              placeholder="Username"
                              className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] text-slate-400">PC Name (optional)</span>
                            <input
                              value={connectMachineName}
                              onChange={(e) => setConnectMachineName(e.target.value)}
                              placeholder="My-PC"
                              className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                            />
                          </label>
                          <label className="space-y-1 sm:col-span-2">
                            <span className="text-[11px] text-slate-400">Invite Code (if set)</span>
                            <input
                              value={connectInviteCode}
                              onChange={(e) => setConnectInviteCode(e.target.value)}
                              placeholder="Optional"
                              className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[12px] font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-brand-400"
                            />
                          </label>
                        </>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setConnectMode((m) => (m === 'login' ? 'register' : 'login'));
                          setConnectErr(null);
                        }}
                        className="text-[11.5px] text-brand-300 hover:text-brand-200"
                      >
                        {connectMode === 'login'
                          ? 'Need a Chud Code Account? Create one'
                          : 'Already have an account? Sign in'}
                      </button>
                      <button
                        type="button"
                        disabled={
                          connectBusy ||
                          !connectServerUrl.trim() ||
                          !connectEmail.trim() ||
                          !connectPassword
                        }
                        onClick={async () => {
                          setConnectBusy(true);
                          setConnectErr(null);
                          try {
                            const payload = {
                              serverUrl: connectServerUrl.trim(),
                              email: connectEmail.trim(),
                              password: connectPassword,
                              displayName: connectDisplayName.trim() || undefined,
                              machineName: connectMachineName.trim() || undefined,
                              inviteCode: connectInviteCode.trim() || undefined,
                            };
                            const res =
                              connectMode === 'register'
                                ? await window.commandDeck.connectRegister(payload)
                                : await window.commandDeck.connectLogin(payload);
                            if (!res.ok) {
                              setConnectErr(res.error || 'Authentication failed');
                            } else if (res.requiresTwoFactor && res.challengeToken) {
                              setConnectChallengeToken(res.challengeToken);
                              setConnectLogin2faCode('');
                            } else {
                              setConnectPassword('');
                              if (res.status) setRemoteStatus(res.status);
                            }
                          } finally {
                            setConnectBusy(false);
                          }
                        }}
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="px-3.5 py-1.5 rounded-lg text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-40"
                      >
                        {connectBusy
                          ? 'Connecting…'
                          : connectMode === 'register'
                            ? 'Create Account & Link PC'
                            : 'Sign In & Link PC'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Permanent Chud Connect Mobile App QR */}
              {remoteCfg.enabled && remoteStatus?.connect?.signedIn && (
                <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] flex flex-col sm:flex-row gap-4 items-center sm:items-start">
                  <div className="shrink-0 p-2 rounded-xl bg-[#0f131c] border border-white/15">
                    {remoteStatus.qrDataUrl ? (
                      <img
                        src={remoteStatus.qrDataUrl}
                        alt="Open Chud Connect on phone"
                        className="w-[152px] h-[152px] rounded-lg"
                      />
                    ) : (
                      <div className="w-[152px] h-[152px] flex items-center justify-center text-[11.5px] text-slate-500">
                        Generating QR…
                      </div>
                    )}
                  </div>

                  <div className="flex-1 min-w-0 w-full space-y-3">
                    <div>
                      <div className="text-[12.5px] font-semibold text-white">
                        Open on Your Phone
                      </div>
                      <p className="text-[11.5px] text-slate-400 mt-0.5 leading-relaxed">
                        Scan in Safari → Share → <span className="text-slate-200">Add to Home Screen</span> once, then sign in with your Chud Code Account. Reconnects automatically across restarts.
                      </p>
                    </div>

                    {remoteStatus.activeUrl && (
                      <div className="flex items-center gap-1.5">
                        <code className="flex-1 truncate bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-[11.5px] font-mono text-brand-300">
                          {remoteStatus.activeUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => copyText('pair-url', remoteStatus.activeUrl!)}
                          className="px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.15] text-[11.5px] text-slate-100 flex items-center gap-1 shrink-0"
                        >
                          {copiedField === 'pair-url' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          <span>{copiedField === 'pair-url' ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void window.commandDeck.openExternalUrl(remoteStatus.activeUrl!)}
                          className="p-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.15] text-slate-200 shrink-0"
                          title="Open in browser"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Connected Devices */}
              {remoteCfg.enabled && (
                <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                      Connected Devices ({remoteStatus?.clients.length || 0})
                    </span>
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        disabled={rotatingToken}
                        onClick={async () => {
                          setRotatingToken(true);
                          try {
                            const next = await window.commandDeck.rotateRemoteToken();
                            setRemoteStatus(next);
                          } finally {
                            setRotatingToken(false);
                          }
                        }}
                        className="text-[11.5px] text-amber-300/90 hover:text-amber-200 flex items-center gap-1"
                        title="Rotate the key phones need to request pairing. Already-paired phones keep working; remove them below to revoke access."
                      >
                        <RefreshCw className={`w-3 h-3 ${rotatingToken ? 'animate-spin' : ''}`} />
                        <span>Reset Pairing Key</span>
                      </button>
                      {(remoteStatus?.clients.length || 0) > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            const next = await window.commandDeck.disconnectAllRemoteClients();
                            setRemoteStatus(next);
                          }}
                          className="text-[11.5px] text-rose-300 hover:text-rose-200"
                        >
                          Disconnect all
                        </button>
                      )}
                    </div>
                  </div>

                  {!remoteStatus?.clients.length ? (
                    <div className="text-[12px] text-slate-500">
                      No phones connected right now.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {remoteStatus.clients.map((c) => (
                        <div
                          key={c.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-black/30 border border-white/[0.07] text-[12px]"
                        >
                          <div className="min-w-0">
                            <div className="text-slate-100 font-medium truncate">
                              {c.deviceLabel}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {c.ip} · connected{' '}
                              {new Date(c.connectedAt).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              const next = await window.commandDeck.disconnectRemoteClient(c.id);
                              setRemoteStatus(next);
                            }}
                            className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 text-[11.5px] shrink-0"
                          >
                            <Unplug className="w-3 h-3" />
                            <span>Disconnect</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
                    <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                      <ShieldCheck className="w-3 h-3 text-emerald-300" />
                      <span>Paired Phones · End-to-end encrypted ({remoteStatus?.pairedDevices?.length || 0})</span>
                    </div>
                    {!remoteStatus?.pairedDevices?.length ? (
                      <div className="text-[12px] text-slate-500">
                        No phones paired yet. Open Chud Connect on your phone and tap Pair; you'll approve it here.
                      </div>
                    ) : (
                      remoteStatus.pairedDevices.map((d) => (
                        <div
                          key={d.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-black/30 border border-white/[0.07] text-[12px]"
                        >
                          <div className="min-w-0">
                            <div className="text-slate-100 font-medium truncate flex items-center gap-1.5">
                              <Smartphone className="w-3 h-3 text-slate-400 shrink-0" />
                              <span className="truncate">{d.label}</span>
                            </div>
                            <div className="text-[11px] text-slate-500">
                              Paired {new Date(d.createdAt).toLocaleDateString()}
                              {d.lastSeenAt ? ` · last used ${new Date(d.lastSeenAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              const next = await window.commandDeck.removeRemoteDevice(d.id);
                              setRemoteStatus(next);
                            }}
                            className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 text-[11.5px] shrink-0"
                            title="Revoke this phone's key. It will need to be paired again."
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Remove</span>
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
