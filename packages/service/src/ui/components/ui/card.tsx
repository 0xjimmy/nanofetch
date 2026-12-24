import { h, type JSX } from "preact";
import { cn } from "../../lib/utils";

type DivProps = JSX.IntrinsicElements["div"];

const cardClass = "flex flex-col gap-6 rounded-xl border bg-card py-6 text-card-foreground shadow-sm";

export function Card({ class: classAttribute, className, ...props }: DivProps) {
  return <div data-slot="card" className={cn(cardClass, classAttribute, className)} {...props} />;
}

export function CardLink({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["a"] & { href: string }) {
  return (
    <a
      data-slot="card"
      class={cn(cardClass, "outline-offset-4 transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring", classAttribute, className)}
      {...props}
    />
  );
}

export function CardHeader({ class: classAttribute, className, ...props }: DivProps) {
  return (
    <div
      data-slot="card-header"
      className={cn("grid auto-rows-min items-start gap-1.5 px-6 has-[>[data-slot=card-action]]:grid-cols-[1fr_auto]", classAttribute, className)}
      {...props}
    />
  );
}

type CardTitleProps = (DivProps & { as?: "div" }) | (JSX.IntrinsicElements["h2"] & { as: "h1" | "h2" | "h3" | "h4" | "h5" | "h6" });

export function CardTitle({ as: Title = "div", class: classAttribute, className, ...props }: CardTitleProps) {
  return h(Title, { "data-slot": "card-title", ...props, className: cn("font-semibold leading-none", classAttribute, className) });
}

export function CardDescription({ class: classAttribute, className, ...props }: DivProps) {
  return <div data-slot="card-description" className={cn("text-sm text-muted-foreground", classAttribute, className)} {...props} />;
}

export function CardAction({ class: classAttribute, className, ...props }: DivProps) {
  return <div data-slot="card-action" className={cn("col-start-2 row-span-2 row-start-1 self-start justify-self-end", classAttribute, className)} {...props} />;
}

export function CardContent({ class: classAttribute, className, ...props }: DivProps) {
  return <div data-slot="card-content" className={cn("px-6", classAttribute, className)} {...props} />;
}

export function CardFooter({ class: classAttribute, className, ...props }: DivProps) {
  return <div data-slot="card-footer" className={cn("flex items-center px-6", classAttribute, className)} {...props} />;
}
