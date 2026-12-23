import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  RotateCw,
  Square,
  X,
} from 'lucide-react';
import type { ChatFileAttachment } from '../../shared/types';

interface WebviewElement extends HTMLElement {
  src: string;
  loadURL: (url: string) => Promise<void>;
  getURL: () => string;
  getTitle: () => string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
  getWebContentsId: () => number;
}

interface Props {
  initialUrl?: string;
  isActive?: boolean;
  agentAction?: string;
  /** Off-screen pane driven only by an agent (never shown to the user). */
  hidden?: boolean;
  onTitleChange?: (title: string) => void;
  onClose: () => void;
  onAttachScreenshot?: (attachment: ChatFileAttachment) => void;
  onInsertPageText?: (text: string) => void;
}

function normalizeInputUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return 'https://www.google.com';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(s)) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

export const BrowserPane: React.FC<Props> = ({
  initialUrl = 'https://www.google.com',
  isActive = true,
  agentAction,
  hidden = false,
  onTitleChange,
  onClose,
  onAttachScreenshot,
  onInsertPageText,
}) => {
  const webviewRef = useRef<WebviewElement | null>(null);
  const webContentsIdRef = useRef<number | null>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const [address, setAddress] = useState(initialUrl);
  const [title, setTitle] = useState('In-App Browser');
  const [loading, setLoading] = useState(false);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (isActive && webContentsIdRef.current !== null) {
      void window.commandDeck.registerBrowserGuest(webContentsIdRef.current);
    }
  }, [isActive]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    const syncNav = () => {
      try {
        const curUrl = wv.getURL();
        const curTitle = wv.getTitle();
        if (curUrl) setAddress(curUrl);
        if (curTitle) {
          setTitle(curTitle);
          onTitleChangeRef.current?.(curTitle);
        }
        setCanBack(wv.canGoBack());
        setCanForward(wv.canGoForward());
      } catch {
        // ignore before dom-ready
      }
    };

    const onDomReady = () => {
      try {
        const id = wv.getWebContentsId();
        webContentsIdRef.current = id;
        if (isActiveRef.current) {
          void window.commandDeck.registerBrowserGuest(id);
        }
      } catch {
        // ignore
      }
      syncNav();
    };

    const onStartLoading = () => setLoading(true);
    const onStopLoading = () => {
      setLoading(false);
      syncNav();
    };
    const onNavigate = () => syncNav();

    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('did-start-loading', onStartLoading);
    wv.addEventListener('did-stop-loading', onStopLoading);
    wv.addEventListener('did-navigate', onNavigate);
    wv.addEventListener('did-navigate-in-page', onNavigate);
    wv.addEventListener('page-title-updated', onNavigate);

    return () => {
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('did-start-loading', onStartLoading);
      wv.removeEventListener('did-stop-loading', onStopLoading);
      wv.removeEventListener('did-navigate', onNavigate);
      wv.removeEventListener('did-navigate-in-page', onNavigate);
      wv.removeEventListener('page-title-updated', onNavigate);
      // A hidden agent pane can be replaced by the user's own tab, which may already have registered
      if (isActiveRef.current && !hiddenRef.current) {
        void window.commandDeck.registerBrowserGuest(null);
      }
    };
  }, []);

  const flash = (msg: string) => {
    setFeedback(msg);
    setTimeout(() => setFeedback(null), 1800);
  };

  const navigateTo = (input: string) => {
    const target = normalizeInputUrl(input);
    setAddress(target);
    const wv = webviewRef.current;
    if (wv) {
      void wv.loadURL(target).catch(() => {});
    }
  };

  const handleCaptureToChat = async () => {
    if (!onAttachScreenshot) return;
    setCapturing(true);
    try {
      const att = await window.commandDeck.captureBrowserToAttachment();
      if (att) {
        onAttachScreenshot(att);
        flash('Screenshot attached to chat!');
      }
    } finally {
      setCapturing(false);
    }
  };

  const handlePageTextToChat = async () => {
    if (!onInsertPageText) return;
    const res = await window.commandDeck.extractBrowserPageText();
    if (res?.text) {
      onInsertPageText(`[From in-app browser: ${res.title} (${res.url})]\n\n${res.text.slice(0, 6000)}`);
      flash('Page text inserted into composer!');
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Top Browser Toolbar */}
      <div className="px-3 py-2 border-b border-white/[0.08] bg-black/25 space-y-1.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Globe className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <span className="text-[12.5px] font-medium text-white truncate">{title}</span>
            {agentAction && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-brand-500/20 border border-brand-400/35 text-[11px] text-brand-200 shrink-0">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>{agentAction}</span>
              </span>
            )}
            {feedback && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/35 text-[11px] text-emerald-200 shrink-0">
                {feedback}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {onAttachScreenshot && (
              <button
                type="button"
                disabled={capturing}
                onClick={() => void handleCaptureToChat()}
                className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] text-[11.5px] text-slate-200 transition-colors disabled:opacity-50"
                title="Capture screenshot of this page and attach to chat"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Shot → Chat</span>
              </button>
            )}
            {onInsertPageText && (
              <button
                type="button"
                onClick={() => void handlePageTextToChat()}
                className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
                title="Send readable page text to composer"
              >
                <FileText className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void window.commandDeck.openExternalUrl(address)}
              className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
              title="Open in external browser"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md hover:bg-white/[0.12] text-slate-400 hover:text-white transition-colors"
              title="Close in-app browser"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Navigation + URL Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(address);
          }}
          className="flex items-center gap-1"
        >
          <button
            type="button"
            disabled={!canBack}
            onClick={() => webviewRef.current?.goBack()}
            className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-300 disabled:opacity-30"
            title="Back"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={!canForward}
            onClick={() => webviewRef.current?.goForward()}
            className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-300 disabled:opacity-30"
            title="Forward"
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => (loading ? webviewRef.current?.stop() : webviewRef.current?.reload())}
            className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-300"
            title={loading ? 'Stop' : 'Reload'}
          >
            {loading ? <Square className="w-3 h-3 fill-current" /> : <RotateCw className="w-3.5 h-3.5" />}
          </button>

          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            placeholder="Enter URL or search..."
            className="flex-1 bg-white/[0.06] border border-white/[0.1] rounded-lg px-2.5 py-1 text-[12.5px] text-white placeholder:text-slate-500 focus:outline-none focus:border-white/25"
          />
        </form>
      </div>

      {/* Sandboxed Electron Webview */}
      <div
        className={`flex-1 min-h-0 bg-white relative overflow-hidden ${
          hidden ? '' : 'rounded-b-[15px]'
        }`}
      >
        <webview
          ref={(el) => {
            webviewRef.current = el as unknown as WebviewElement | null;
          }}
          src={initialUrl}
          partition="persist:chudbrowser"
          className={`w-full h-full ${hidden ? '' : 'rounded-b-[15px]'}`}
        />
      </div>
    </div>
  );
};
