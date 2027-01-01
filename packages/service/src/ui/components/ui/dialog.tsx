import { useSignal, type Signal } from "@preact/signals";
import { createContext, type ComponentChildren, type JSX, type RefObject } from "preact";
import { useContext, useId, useLayoutEffect, useRef } from "preact/hooks";
import { cn } from "../../lib/utils";
import { X } from "../../lib/icons";
import { Button, type ButtonProps } from "./button";

type DialogContextValue = {
  open: boolean | Signal<boolean>;
  setOpen: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  titleId: string;
  descriptionId: string;
};

const DialogContext = createContext<DialogContextValue | null>(null);

function useDialogContext(): DialogContextValue {
  const context = useContext(DialogContext);
  if (context === null) throw new Error("Use Dialog parts inside Dialog.");
  return context;
}

export type DialogProps = { open?: boolean | Signal<boolean>; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; children?: ComponentChildren };

export function Dialog({ open, defaultOpen = false, onOpenChange, children }: DialogProps) {
  const internal = useSignal(defaultOpen);
  const state = open ?? internal;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const update = (next: boolean) => {
    if ((typeof state === "boolean" ? state : state.peek()) === next) return;
    if (typeof state !== "boolean") state.value = next;
    onOpenChange?.(next);
  };
  return <DialogContext.Provider value={{ open: state, setOpen: update, triggerRef, titleId, descriptionId }}>{children}</DialogContext.Provider>;
}

export function DialogTrigger({ onClick, ...props }: ButtonProps) {
  const context = useDialogContext();
  return (
    <Button
      {...props}
      type="button"
      data-slot="dialog-trigger"
      aria-haspopup="dialog"
      aria-expanded={context.open}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        context.triggerRef.current = event.currentTarget;
        context.setOpen(true);
      }}
    />
  );
}

export type DialogContentProps = Omit<JSX.IntrinsicElements["div"], "role"> & {
  role?: "dialog" | "alertdialog";
  showCloseButton?: boolean;
  dismissOnBackdrop?: boolean;
  dialogClassName?: string;
};

export function DialogContent({
  class: classAttribute,
  className,
  children,
  role,
  showCloseButton = true,
  dismissOnBackdrop = role !== "alertdialog",
  dialogClassName,
  ...props
}: DialogContentProps) {
  const { open, setOpen, triggerRef, titleId, descriptionId } = useDialogContext();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const sync = (next: boolean) => {
      if (next === dialog.open) return;
      if (next) dialog.showModal();
      else {
        dialog.close();
        triggerRef.current?.focus();
      }
    };
    if (typeof open === "boolean") return sync(open);
    // Let pending DOM bindings settle before showModal forces a layout.
    let frame = 0;
    const stop = open.subscribe((next) => {
      cancelAnimationFrame(frame);
      if (next !== dialog.open) frame = requestAnimationFrame(() => sync(next));
    });
    return () => {
      stop();
      cancelAnimationFrame(frame);
    };
  }, [open, triggerRef]);

  return (
    <dialog
      ref={dialogRef}
      data-slot="dialog"
      role={role}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      class={cn(
        "m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-auto rounded-xl bg-popover p-0 text-sm text-popover-foreground ring-1 ring-foreground/10 open:grid",
        dialogClassName,
      )}
      onCancel={(event) => {
        event.preventDefault();
        setOpen(false);
      }}
      onClose={() => {
        if (dialogRef.current?.open === false) setOpen(false);
      }}
      onClick={(event) => {
        if (!dismissOnBackdrop || event.defaultPrevented || event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setOpen(false);
      }}
    >
      <div {...props} data-slot="dialog-content" class={cn("relative grid min-w-0 gap-4 p-4", classAttribute, className)}>
        {children}
        {showCloseButton && (
          <DialogClose variant="ghost" size="icon-sm" class="absolute end-2 top-2 size-7">
            <X className="size-4" aria-hidden="true" />
            <span class="sr-only">Close</span>
          </DialogClose>
        )}
      </div>
    </dialog>
  );
}

export function DialogHeader({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["div"]) {
  return <div {...props} data-slot="dialog-header" class={cn("flex flex-col gap-2", classAttribute, className)} />;
}

export function DialogFooter({ class: classAttribute, className, children, showCloseButton = false, ...props }: JSX.IntrinsicElements["div"] & { showCloseButton?: boolean }) {
  return (
    <div
      {...props}
      data-slot="dialog-footer"
      class={cn("-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end", classAttribute, className)}
    >
      {children}
      {showCloseButton && <DialogClose>Close</DialogClose>}
    </div>
  );
}

export function DialogTitle({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["h2"]) {
  const context = useDialogContext();
  return <h2 {...props} id={context.titleId} data-slot="dialog-title" class={cn("font-heading text-base leading-none font-medium", classAttribute, className)} />;
}

export function DialogDescription({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["p"]) {
  const context = useDialogContext();
  return <p {...props} id={context.descriptionId} data-slot="dialog-description" class={cn("text-sm text-muted-foreground", classAttribute, className)} />;
}

export function DialogClose({ onClick, ...props }: ButtonProps) {
  const context = useDialogContext();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      {...props}
      data-slot="dialog-close"
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) context.setOpen(false);
      }}
    />
  );
}
