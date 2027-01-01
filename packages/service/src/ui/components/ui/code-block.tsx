import { useSignal, type Signal } from "@preact/signals";
import type { ComponentChildren, JSX } from "preact";
import { Download, WrapText } from "../../lib/icons";
import { cn } from "../../lib/utils";
import { Button, type ButtonProps } from "./button";
import { CopyButton, type CopyButtonProps } from "./copy-button";

export type CodeBlockVariant = "default" | "destructive" | "muted" | "plain";
export type CodeBlockSize = "default" | "sm";
export type CodeBlockExpandControl = "header" | "footer" | "both";

type CodeBlockElementProps = Omit<JSX.IntrinsicElements["div"], "children" | "class" | "className"> & {
  class?: string;
  className?: string;
  variant?: CodeBlockVariant;
  size?: CodeBlockSize;
};

type CodeBlockContentProps = CodeBlockElementProps & { children: ComponentChildren; code?: never; mode?: never; label?: never; collapsible?: never; codeClassName?: never };

type CodeBlockTextProps = CodeBlockElementProps & {
  code: string;
  children?: never;
  mode?: "code" | "terminal";
  label?: string;
  language?: string;
  collapsible?: boolean;
  collapsedHeight?: number;
  expandedHeight?: number;
  expandControl?: CodeBlockExpandControl;
  codeClassName?: string;
  lineNumbers?: boolean;
  copyable?: boolean;
  syntaxHighlighting?: boolean;
  expandLabel?: string;
  collapseLabel?: string;
  copyPosition?: "top" | "center";
  wrap?: boolean;
  showWrapToggle?: boolean;
  startLine?: number;
  downloadable?: boolean;
  downloadFileName?: string;
};

export type CodeBlockProps = CodeBlockContentProps | CodeBlockTextProps;

export function CodeBlock(props: CodeBlockProps) {
  const { class: classAttribute, className, variant = "default", size = "default", ...rest } = props;
  const expanded = useSignal(false);
  const wrapped = useSignal(typeof props.code === "string" ? (props.wrap ?? false) : false);
  const classNames = cn(
    "group/code-block relative flex w-full min-w-0 flex-col overflow-hidden rounded-lg border bg-muted/40",
    variant === "destructive" && "border-destructive/40 bg-destructive/5",
    variant === "muted" && "border-0 bg-muted",
    variant === "plain" && "border-0 bg-transparent",
    size === "sm" && "text-xs",
    classAttribute,
    className,
  );

  if (typeof rest.code !== "string") {
    const { children, ...elementProps } = rest;
    return (
      <div {...elementProps} data-slot="code-block" data-variant={variant} data-size={size} class={classNames}>
        {children}
      </div>
    );
  }

  const {
    code,
    mode = "code",
    label,
    language,
    collapsible = false,
    collapsedHeight = 108,
    expandedHeight = 360,
    expandControl = "both",
    codeClassName,
    lineNumbers = false,
    copyable = true,
    syntaxHighlighting = true,
    expandLabel = "Expand",
    collapseLabel = "Collapse",
    copyPosition = "top",
    showWrapToggle = false,
    startLine = 1,
    downloadable = false,
    downloadFileName,
    ...elementProps
  } = rest;
  const fileName = downloadFileName ?? label ?? "code.txt";
  const headerVisible = label !== undefined || showWrapToggle || downloadable || (collapsible && expandControl !== "footer");
  return (
    <div data-slot="code-block" data-variant={variant} data-size={size} class={classNames} {...elementProps}>
      {headerVisible && (
        <CodeBlockHeader>
          {label !== undefined && (
            <>
              <CodeBlockFileTypeIcon fileName={label} language={language} />
              <CodeBlockTitle>{label}</CodeBlockTitle>
            </>
          )}
          <CodeBlockActions>
            {showWrapToggle && <CodeBlockWrapButton wrapped={wrapped} />}
            {downloadable && <CodeBlockDownloadButton value={code} fileName={fileName} />}
            {collapsible && expandControl !== "footer" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="h-7 px-2 text-xs font-normal text-muted-foreground shadow-none"
                aria-expanded={expanded.value}
                onClick={() => {
                  expanded.value = !expanded.value;
                }}
              >
                {expanded.value ? collapseLabel : expandLabel}
              </Button>
            )}
            {collapsible && expandControl !== "footer" && copyable && <CodeBlockDivider />}
            {copyable && <CodeBlockCopyButton value={code} />}
          </CodeBlockActions>
        </CodeBlockHeader>
      )}
      <ConvenienceContent
        code={code}
        mode={mode}
        collapsible={collapsible}
        collapsedHeight={collapsedHeight}
        expandedHeight={expandedHeight}
        expandControl={expandControl}
        className={codeClassName}
        lineNumbers={lineNumbers}
        startLine={startLine}
        syntaxHighlighting={syntaxHighlighting}
        wrapped={wrapped}
        expanded={expanded}
      />
      {!headerVisible && copyable && (
        <CodeBlockActions className={copyPosition === "center" ? "top-1/2 -translate-y-1/2" : undefined}>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      )}
    </div>
  );
}

export function CodeBlockHeader({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["div"]) {
  return (
    <div
      data-slot="code-block-header"
      class={cn("flex min-w-0 shrink-0 items-center gap-2 border-b px-3 py-2 [&:has([data-slot=code-block-title])]:*:min-w-0", classAttribute, className)}
      {...props}
    />
  );
}

export function CodeBlockTitle({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["div"]) {
  return (
    <div
      data-slot="code-block-title"
      class={cn("min-w-0 truncate text-xs font-medium text-muted-foreground [&_svg]:pointer-events-none [&_svg]:inline-block [&_svg]:align-middle", classAttribute, className)}
      {...props}
    />
  );
}

export function CodeBlockFileTypeIcon({ fileName, language, class: classAttribute, className }: { fileName?: string | undefined; language?: string | undefined; class?: string; className?: string }) {
  const key = (language ?? (fileName?.includes(".") ? fileName.split(".").pop() : ""))?.toLowerCase() ?? "";
  const type =
    key === "tsx" || key === "ts" ? "TS"
    : key === "jsx" || key === "js" ? "JS"
    : key === "css" ? "CSS"
    : key === "json" ? "{}"
    : key === "sh" || key === "bash" || key === "zsh" ? "$"
    : key === "http" ? "HTTP"
    : key === "txt" ? "TXT"
    : null;
  if (!type) return null;
  return (
    <span
      data-slot="code-block-file-type"
      aria-hidden="true"
      class={cn("inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[2px] bg-muted px-1 text-[9px] leading-none font-bold text-foreground/80", classAttribute, className)}
    >
      {type}
    </span>
  );
}

export function CodeBlockDivider({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span data-slot="code-block-divider" aria-hidden="true" class={cn("mx-1 h-4 w-px shrink-0 bg-border", classAttribute, className)} {...props} />;
}

export function CodeBlockActions({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["div"]) {
  return (
    <div
      data-slot="code-block-actions"
      class={cn(
        "ms-auto flex shrink-0 items-center gap-1 [[data-slot=code-block]>&]:absolute [[data-slot=code-block]>&]:end-2 [[data-slot=code-block]>&]:top-2 [[data-slot=code-block]>&]:z-10",
        classAttribute,
        className,
      )}
      {...props}
    />
  );
}

export type CodeBlockCopyButtonProps = CopyButtonProps;

export function CodeBlockCopyButton({ class: classAttribute, className, ...props }: CodeBlockCopyButtonProps) {
  return <CopyButton data-slot="code-block-copy-button" class={cn("text-muted-foreground", classAttribute, className)} {...props} />;
}

export type CodeBlockDownloadButtonProps = Omit<ButtonProps, "children"> & { value: string; fileName: string };

export function CodeBlockDownloadButton({ value, fileName, class: classAttribute, className, ...props }: CodeBlockDownloadButtonProps) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([value], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Button
      data-slot="code-block-download-button"
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="Download"
      class={cn("text-muted-foreground", classAttribute, className)}
      onClick={download}
      {...props}
    >
      <Download />
    </Button>
  );
}

export function CodeBlockWrapButton({ wrapped, class: classAttribute, className, ...props }: Omit<ButtonProps, "children"> & { wrapped: Signal<boolean> }) {
  return (
    <Button
      data-slot="code-block-wrap-button"
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={wrapped.value ? "Disable line wrapping" : "Wrap lines"}
      aria-pressed={wrapped.value}
      class={cn("text-muted-foreground", classAttribute, className)}
      onClick={() => {
        wrapped.value = !wrapped.value;
      }}
      {...props}
    >
      <WrapText />
    </Button>
  );
}

export type CodeBlockContentPropsForPre = Omit<JSX.IntrinsicElements["pre"], "children" | "class" | "className"> & {
  class?: string;
  className?: string;
  children: ComponentChildren;
  wrap?: boolean;
  lineNumbers?: boolean;
  startLine?: number;
  highlighted?: boolean;
};

export function CodeBlockContent({
  class: classAttribute,
  className,
  children,
  style,
  wrap = false,
  lineNumbers = false,
  startLine = 1,
  highlighted = false,
  ...props
}: CodeBlockContentPropsForPre) {
  const lines = typeof children === "string" ? children.replace(/\n$/, "").split("\n") : undefined;
  const content =
    lines !== undefined && lineNumbers
      ? lines.map((line, index) => (
          <CodeBlockLine key={index} number={startLine + index}>
            {highlighted ? highlightCodeLine(line, index) : line.length > 0 ? line : "\n"}
          </CodeBlockLine>
        ))
      : children;
  const contentStyle = typeof style === "string" ? style : { counterReset: `line ${startLine - 1}`, ...style };
  return (
    <pre
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      data-numbered={lineNumbers || undefined}
      dir="ltr"
      tabIndex={0}
      style={contentStyle}
      class={cn(
        "min-h-0 min-w-0 overflow-auto text-start font-mono text-[13px] leading-6 outline-none scrollbar-none",
        wrap && "whitespace-pre-wrap break-words",
        classAttribute,
        className,
      )}
      {...props}
    >
      <code data-slot="code-block-code" class={cn("block min-h-lh min-w-max content-start", lineNumbers && "grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3", wrap && "min-w-0")}>
        {content}
      </code>
    </pre>
  );
}

export type CodeBlockLineProps = JSX.IntrinsicElements["span"] & { variant?: "default" | "added" | "removed" | "highlighted"; number?: number };

export function CodeBlockLine({ class: classAttribute, className, variant = "default", number, children, ...props }: CodeBlockLineProps) {
  const empty = children === undefined || children === null || children === "";
  return (
    <span
      data-slot="code-block-line"
      data-variant={variant}
      class={cn(
        "min-h-lh border-s-2 border-transparent",
        number === undefined ? "block" : "col-span-2 grid grid-cols-subgrid",
        variant === "added" && "border-emerald-500 bg-emerald-500/10",
        variant === "removed" && "border-red-500 bg-red-500/10",
        variant === "highlighted" && "border-amber-500 bg-amber-500/10",
        classAttribute,
        className,
      )}
      {...props}
    >
      {number !== undefined && (
        <span aria-hidden="true" class="col-start-1 w-6 select-none text-end text-muted-foreground">
          {number}
        </span>
      )}
      <span data-slot="code-block-line-content" class={cn("min-w-0", number !== undefined && "col-start-2")}>
        {empty ? "\n" : children}
      </span>
    </span>
  );
}

export function CodeBlockFooter({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["div"]) {
  return (
    <div data-slot="code-block-footer" class={cn("flex min-w-0 shrink-0 items-center border-t px-3 py-2 text-xs text-muted-foreground", classAttribute, className)} {...props} />
  );
}

function ConvenienceContent({
  code,
  mode,
  collapsible,
  collapsedHeight,
  expandedHeight,
  expandControl,
  className,
  lineNumbers,
  startLine,
  syntaxHighlighting,
  wrapped,
  expanded,
}: {
  code: string;
  mode: "code" | "terminal";
  collapsible: boolean;
  collapsedHeight: number;
  expandedHeight: number;
  expandControl: CodeBlockExpandControl;
  className?: string | undefined;
  lineNumbers: boolean;
  startLine: number;
  syntaxHighlighting: boolean;
  wrapped: Signal<boolean>;
  expanded: Signal<boolean>;
}) {
  const lines = code.split("\n");
  const numbered = mode === "code" && lineNumbers;
  const content =
    mode === "terminal"
      ? code
      : lines.map((line, lineIndex) => {
          const rendered = syntaxHighlighting ? highlightCodeLine(line, lineIndex) : line.length > 0 ? line : "\n";
          return numbered ? (
            <CodeBlockLine key={lineIndex} number={startLine + lineIndex}>
              {rendered}
            </CodeBlockLine>
          ) : (
            <span key={lineIndex} class="block min-h-lh">
              {rendered}
            </span>
          );
        });
  return (
    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <CodeBlockContent
        lineNumbers={numbered}
        startLine={startLine}
        wrap={wrapped.value}
        style={collapsible ? { maxHeight: expanded.value ? `${expandedHeight}px` : `${collapsedHeight}px` } : undefined}
        class={cn(
          "flex-1 px-4 py-3",
          collapsible && (expanded.value ? "overflow-auto scrollbar-none" : "overflow-hidden"),
          collapsible && "motion-safe:transition-[max-height] motion-safe:duration-[var(--motion-expand-duration,360ms)] motion-safe:ease-in-out",
          collapsible && !expanded.value && "pb-12",
          className,
        )}
      >
        {content}
      </CodeBlockContent>
      {collapsible && expandControl !== "header" && (
        <div
          data-slot="code-block-preview-fade"
          inert={expanded.value}
          class={cn(
            "absolute inset-x-0 bottom-0 flex h-12 items-center justify-center bg-linear-to-b from-muted/0 to-muted/70 motion-safe:transition-[opacity,translate] motion-safe:duration-[var(--motion-expand-duration,360ms)] motion-safe:ease-in-out",
            expanded.value && "pointer-events-none translate-y-2 opacity-0",
          )}
        >
          <button
            type="button"
            class="rounded-md border bg-background px-3 py-1.5 text-xs shadow-sm transition-colors hover:bg-accent"
            aria-expanded={expanded.value}
            onClick={(event) => {
              event.currentTarget.parentElement?.previousElementSibling?.querySelector("code")?.closest("pre")?.focus({ preventScroll: true });
              expanded.value = true;
            }}
          >
            View Code
          </button>
        </div>
      )}
    </div>
  );
}

const CODE_TOKEN =
  /(\/\/.*$|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b(?:import|from|export|function|return|const|let|var|type|interface|default|as|await|async|new|if|else|for|of|in|while|try|catch|finally|throw|yield|typeof|satisfies|extends)\b)|(\b(?:true|false|null|undefined|\d+(?:\.\d+)?)\b)|(<\/?[A-Za-z][\w.-]*)|([{}()[\],.;])/g;

function highlightCodeLine(line: string, lineIndex: number): ComponentChildren {
  const parts: ComponentChildren[] = [];
  let cursor = 0;
  for (const match of line.matchAll(CODE_TOKEN)) {
    const position = match.index ?? 0;
    if (position > cursor) parts.push(line.slice(cursor, position));
    const token = match[0];
    const color =
      match[1] !== undefined
        ? "text-muted-foreground italic"
        : match[2] !== undefined
          ? "text-sky-800 dark:text-sky-300"
          : match[3] !== undefined
            ? "text-rose-800 dark:text-rose-300"
            : match[4] !== undefined
              ? "text-amber-800 dark:text-amber-300"
              : match[5] !== undefined
                ? "text-violet-800 dark:text-violet-300"
                : "text-muted-foreground";
    parts.push(
      <span key={`${lineIndex}-${position}`} class={color}>
        {token}
      </span>,
    );
    cursor = position + token.length;
  }
  if (cursor < line.length) parts.push(line.slice(cursor));
  return parts.length > 0 ? parts : "\n";
}
