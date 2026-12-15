import { type ReactNode, useLayoutEffect, useRef } from 'react';

type Props = {
  label: string;
  dismiss: () => void;
  children: ReactNode;
};

// The work area scrolls independently from the window. Mount the decision
// in the browser's top layer so no scroll offset can conceal a role or cost.
export function MaterialDialog({ label, dismiss, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="mf-modal"
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      {children}
    </dialog>
  );
}
