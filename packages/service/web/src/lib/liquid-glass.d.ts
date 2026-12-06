declare module "@/components/liquid-glass" {
  import type { ComponentProps, HTMLAttributes, ReactNode } from "react";

  export type GlassMaterial = "clear" | "tinted";
  export type GlassTempo = "default" | "quick";
  export type GlassButtonSize = "sm" | "md" | "lg" | "xl";
  export type GlassSlideSize = "sm" | "md" | "lg" | "xl";
  export type GlassOptics = Record<string, unknown>;

  export type GlassButtonProps = {
    children?: ReactNode;
    material?: GlassMaterial;
    size?: GlassButtonSize;
    icon?: ReactNode;
    iconPosition?: "start" | "end";
    tint?: number;
    pull?: boolean;
    asChild?: boolean;
    tempo?: GlassTempo;
    className?: string;
  } & Omit<ComponentProps<"button">, "children" | "className">;
  export function GlassButton(props: GlassButtonProps): ReactNode;

  export type GlassActionSweep = {
    change?: () => unknown;
    from?: "top" | "bottom" | "left" | "right" | "center";
    colors?: readonly string[] | null;
    look?: "wave" | "band";
    tune?: Record<string, unknown>;
  };

  export type GlassActionButtonProps = {
    children: ReactNode;
    onAction: () => unknown;
    onActionError?: (error: unknown) => void;
    pendingLabel?: ReactNode;
    successLabel?: ReactNode;
    errorLabel?: ReactNode;
    resetAfter?: number;
    resetKey?: unknown;
    icon?: ReactNode;
    sweep?: boolean | GlassActionSweep;
    material?: GlassMaterial;
    size?: "sm" | "md" | "lg";
    tint?: number;
    className?: string;
  } & Omit<ComponentProps<"button">, "children" | "className" | "onClick">;
  export function GlassActionButton(props: GlassActionButtonProps): ReactNode;

  export type GlassTabOption<T extends string> = {
    value: T;
    label: ReactNode;
    icon?: ReactNode;
    "aria-label"?: string;
  };
  export type GlassTabsProps<T extends string> = {
    options: readonly GlassTabOption<T>[];
    value: T | null;
    onValueChange: (value: T) => void;
    "aria-label": string;
    name?: string;
    size?: "sm" | "md" | "lg";
    disabled?: boolean;
    highlightClassName?: string;
    className?: string;
  };
  export function GlassTabs<T extends string>(props: GlassTabsProps<T>): ReactNode;

  export function GlassLens(props: { value: string | number | null; disabled?: boolean }): ReactNode;

  export type GlassBadgeProps = {
    children: string;
    dotColor?: string;
    speed?: number;
    tint?: number;
    className?: string;
  };
  export function GlassBadge(props: GlassBadgeProps): ReactNode;

  export type GlassSlideToConfirmProps = {
    children: string;
    onConfirm: () => unknown;
    onConfirmError?: (error: unknown) => void;
    pendingLabel?: string;
    successLabel?: string;
    errorLabel?: string;
    threshold?: number;
    resetAfter?: number;
    hint?: boolean;
    shimmer?: boolean;
    icon?: ReactNode;
    size?: GlassSlideSize;
    fillClassName?: string;
    fill?: boolean;
    mirror?: boolean;
    disabled?: boolean;
    className?: string;
  };
  export function GlassSlideToConfirm(props: GlassSlideToConfirmProps): ReactNode;

  export type GlassCardProps = {
    children?: ReactNode;
    material?: GlassMaterial;
    tint?: number;
    blur?: number;
    live?: boolean;
    optics?: GlassOptics;
    className?: string;
  } & Omit<HTMLAttributes<HTMLDivElement>, "children" | "className">;
  export function GlassCard(props: GlassCardProps): ReactNode;

  export type GlassButtonGroupSize = "sm" | "md" | "lg";
  export function GlassButtonGroup(props: {
    children?: ReactNode;
    "aria-label"?: string;
    size?: GlassButtonGroupSize;
    orientation?: "horizontal" | "vertical";
    material?: GlassMaterial;
    tint?: number;
    className?: string;
  }): ReactNode;
  export function GlassButtonGroupItem(props: {
    children?: ReactNode;
    asChild?: boolean;
    reveal?: string;
    className?: string;
  } & Omit<ComponentProps<"button">, "children" | "className">): ReactNode;
  export function GlassButtonGroupSeparator(props: { className?: string }): ReactNode;

  export function setGlassTempo(tempo: GlassTempo): void;
  export function glassTempo(): GlassTempo;
}

declare module "@/components/liquid-glass/glass-button" {
  export { GlassButton, type GlassButtonProps, type GlassButtonSize } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-action-button" {
  export { GlassActionButton, type GlassActionButtonProps, type GlassActionSweep } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-tabs" {
  export { GlassTabs, type GlassTabsProps, type GlassTabOption } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-lens" {
  export { GlassLens } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-badge" {
  export { GlassBadge, type GlassBadgeProps } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-slide-to-confirm" {
  export { GlassSlideToConfirm, type GlassSlideToConfirmProps, type GlassSlideSize } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-card" {
  export { GlassCard, type GlassCardProps } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-button-group" {
  export {
    GlassButtonGroup,
    GlassButtonGroupItem,
    GlassButtonGroupSeparator,
    type GlassButtonGroupSize,
  } from "@/components/liquid-glass";
}

declare module "@/components/liquid-glass/glass-dropdown-menu" {
  import type { CSSProperties, ReactNode } from "react";
  export function GlassDropdownMenu(props: {
    children: ReactNode;
    over?: "center" | "edge";
    from?: "top" | "bottom" | "left" | "right";
    tempo?: "default" | "quick";
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }): ReactNode;
  export function GlassDropdownMenuTrigger(props: {
    children: ReactNode;
    className?: string;
    asChild?: boolean;
  }): ReactNode;
  export function GlassDropdownMenuContent(props: {
    children: ReactNode;
    className?: string;
    sideOffset?: number;
    align?: "start" | "center" | "end";
  }): ReactNode;
  export function GlassDropdownMenuItem(props: {
    children: ReactNode;
    className?: string;
    disabled?: boolean;
    onSelect?: () => void;
  }): ReactNode;
  export function GlassDropdownMenuSeparator(props: {
    className?: string;
    style?: CSSProperties;
  }): ReactNode;
}

declare module "@/components/liquid-glass/glass-select" {
  import type { ReactNode } from "react";
  export type GlassSelectOption = { value: string; label: ReactNode; disabled?: boolean };
  export type GlassSelectProps = {
    label: ReactNode;
    options: GlassSelectOption[];
    value?: string | null;
    defaultValue?: string | null;
    onValueChange?: (value: string | null) => void;
    placeholder?: string;
    disabled?: boolean;
    name?: string;
    tempo?: "default" | "quick";
    className?: string;
  };
  export function GlassSelect(props: GlassSelectProps): ReactNode;
}

declare module "@/components/liquid-glass/glass-input" {
  import type { ComponentProps, ReactNode } from "react";
  export type GlassInputSize = "sm" | "md" | "lg";
  export type GlassInputProps = {
    size?: GlassInputSize;
    start?: ReactNode;
    end?: ReactNode;
    clearable?: boolean;
    clearLabel?: string;
    shake?: boolean;
    material?: "clear" | "tinted";
    tint?: number;
    blur?: number;
    className?: string;
    inputClassName?: string;
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string, details?: unknown) => void;
  } & Omit<ComponentProps<"input">, "size" | "className" | "value" | "defaultValue">;
  export function GlassInput(props: GlassInputProps): ReactNode;
  export function GlassInputError(props: {
    children: ReactNode;
    match?: string | boolean;
    hideAfter?: number;
    className?: string;
  }): ReactNode;
}

declare module "@/components/liquid-glass/glass-dialog" {
  import type { ComponentProps, HTMLAttributes, ReactNode } from "react";
  export function GlassDialog(props: {
    children?: ReactNode;
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean, details?: unknown) => void;
    modal?: boolean | "trap-focus";
    dismissible?: boolean;
    alert?: boolean;
  }): ReactNode;
  export function GlassDialogTrigger(props: {
    children?: ReactNode;
    asChild?: boolean;
    className?: string;
    material?: "clear" | "tinted";
    size?: "sm" | "md" | "lg" | "xl";
    disabled?: boolean;
  }): ReactNode;
  export function GlassDialogContent(props: {
    children?: ReactNode;
    className?: string;
    dim?: number;
    tint?: number;
    blur?: number;
    inline?: boolean;
  }): ReactNode;
  export function GlassDialogTitle(props: { children?: ReactNode; className?: string }): ReactNode;
  export function GlassDialogDescription(props: { children?: ReactNode; className?: string }): ReactNode;
  export function GlassDialogFooter(props: {
    children?: ReactNode;
    className?: string;
    stack?: boolean;
  } & Omit<HTMLAttributes<HTMLDivElement>, "className">): ReactNode;
  export function GlassDialogClose(props: {
    children?: ReactNode;
    variant?: "quiet" | "solid" | "destructive";
    className?: string;
    action?: () => unknown;
  } & Omit<ComponentProps<"button">, "className">): ReactNode;
}

declare module "@/components/liquid-glass/glass-accordion" {
  import type { ReactNode } from "react";
  export type GlassAccordionVariant = "pills" | "tiles";
  export function GlassAccordion(props: {
    children?: ReactNode;
    className?: string;
    variant?: GlassAccordionVariant;
    value?: string[];
    defaultValue?: string[];
    onValueChange?: (value: string[], details?: unknown) => void;
    multiple?: boolean;
    collapsible?: boolean;
    disabled?: boolean;
    bounce?: boolean;
    tint?: number;
    blur?: number;
    tempo?: "default" | "quick";
    keepMounted?: boolean;
    hiddenUntilFound?: boolean;
  }): ReactNode;
  export function GlassAccordionList(props: { children?: ReactNode; className?: string; "aria-label"?: string }): ReactNode;
  export function GlassAccordionItem(props: {
    children?: ReactNode;
    value: string;
    id?: string;
    disabled?: boolean;
    className?: string;
    onOpenChange?: (open: boolean) => void;
  }): ReactNode;
  export function GlassAccordionTrigger(props: { children?: ReactNode; className?: string }): ReactNode;
  export function GlassAccordionContent(props: {
    children?: ReactNode;
    className?: string;
    keepMounted?: boolean;
    hiddenUntilFound?: boolean;
  }): ReactNode;
  export function GlassAccordionPrevious(props: { className?: string; "aria-label"?: string }): ReactNode;
  export function GlassAccordionNext(props: { className?: string; "aria-label"?: string }): ReactNode;
  export function GlassAccordionClose(props: { className?: string; "aria-label"?: string }): ReactNode;
}

declare module "@/components/liquid-glass/glass-sweep" {
  export type SweepFrom = "top" | "bottom" | "left" | "right" | "center";
  export const SWEEP: Record<string, unknown>;
  export function sweepFrom(
    control: Element,
    from?: SweepFrom,
  ): { at: { x: number; y: number }; keep: Element; under: Element; span: number; above: number; from: SweepFrom };
  export function sweepPage(options: {
    work: Promise<unknown>;
    change?: () => unknown;
    from?: SweepFrom;
    colors?: readonly string[] | null;
    look?: "wave" | "band";
    at?: { x: number; y: number };
    keep?: Element;
    under?: Element | null;
    span?: number;
    above?: number;
    tune?: Record<string, unknown>;
  }): boolean;
}
