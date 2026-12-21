import { useLayoutEffect, useRef, type ReactNode } from "react";
import "./settings-dialog.css";

type SettingsDialogProps = {
  className: string;
  labelledBy: string;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
};

// The gallery and library panels mount outside the React root. A native
// modal stays above them without changing which panel is open.
export default function SettingsDialog({
  className, labelledBy, onClose, busy = false, children
}: SettingsDialogProps) {
  const modal = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return <dialog ref={modal} className={`settings-dialog ${className}`}
    aria-labelledby={labelledBy} aria-busy={busy}
    onCancel={event => {
      event.preventDefault();
      if (!busy) onClose();
    }}
    onClick={event => {
      if (!busy && event.target === event.currentTarget) onClose();
    }}
    onKeyDown={event => event.stopPropagation()}
    onPaste={event => event.stopPropagation()}>
    {children}
  </dialog>;
}
