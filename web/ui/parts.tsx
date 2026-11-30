import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { describeError } from "./api.ts";
import { t } from "./i18n.ts";

// The parts the panel and the built-in modules are made of (their look is in web/app.css)

export function Dialog({ title, wide, onClose, children, actions }: {
  title: string;
  wide?: boolean;
  onClose: () => void;
  children: ComponentChildren;
  actions?: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      class={wide ? "dialog wide" : "dialog"}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <h2>{title}</h2>
        <button type="button" class="quiet close" aria-label={t("Zamknij", "Close")} onClick={onClose}>×</button>
      </header>
      <div class="dialog-body">{children}</div>
      {actions && <footer>{actions}</footer>}
    </dialog>
  );
}

// a button whose work takes a moment: off while it runs; an error goes to onError
export function ActionButton({ work, onError, kind = "", disabled, children, type = "button" }: {
  work: () => unknown;
  onError: (message: string) => void;
  kind?: string;
  disabled?: boolean;
  children: ComponentChildren;
  type?: "button" | "submit";
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type={type}
      class={kind}
      disabled={disabled || busy}
      aria-busy={busy}
      onClick={async (event) => {
        event.preventDefault();
        setBusy(true);
        try {
          await work();
        } catch (error) {
          onError(describeError(error));
        } finally {
          setBusy(false);
        }
      }}
    >
      {children}
    </button>
  );
}

// asks before something that cannot be taken back; with `password` it also asks for the owner's password
export function ConfirmDialog({ title, text, action, password, onConfirm, onClose }: {
  title: string;
  text: ComponentChildren;
  action: string;
  password?: boolean;
  onConfirm: (password: string) => unknown;
  onClose: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={(
        <>
          <button type="button" onClick={onClose}>{t("Anuluj", "Cancel")}</button>
          <ActionButton
            kind="danger"
            disabled={password === true && secret === ""}
            work={async () => {
              await onConfirm(secret);
              onClose();
            }}
            onError={setError}
          >
            {action}
          </ActionButton>
        </>
      )}
    >
      <p>{text}</p>
      {password && (
        <Field label={t("Hasło właściciela", "Owner's password")}>
          <input type="password" autocomplete="current-password" value={secret} onInput={(event) => setSecret(event.currentTarget.value)} />
        </Field>
      )}
      {error && <p class="problem" role="alert">{error}</p>}
    </Dialog>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ComponentChildren; children: ComponentChildren }) {
  return (
    <label class="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function CopyBox({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="copy-box">
      <code>{text}</code>
      <button
        type="button"
        onClick={async () => {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2_000);
        }}
      >
        {copied ? t("Skopiowano", "Copied") : t("Kopiuj", "Copy")}
      </button>
    </div>
  );
}

// calls `work` now and every `seconds`, also right after the page is shown again
export function usePolling(work: () => unknown, seconds: number, dependencies: readonly unknown[]): void {
  const latest = useRef(work);
  latest.current = work;
  useEffect(() => {
    const run = (): void => {
      if (!document.hidden) void latest.current();
    };
    run();
    const timer = setInterval(run, seconds * 1000);
    document.addEventListener("visibilitychange", run);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, dependencies);
}
