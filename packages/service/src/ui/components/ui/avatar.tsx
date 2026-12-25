import type { JSX } from "preact";
import { cn } from "../../lib/utils";

export function Avatar({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span data-slot="avatar" className={cn(
    "relative flex size-8 shrink-0 overflow-hidden rounded-full",
    "[&:has(>img[data-loaded])>[data-slot=avatar-fallback]]:hidden",
    classAttribute, className,
  )} {...props} />;
}

export function AvatarImage({ class: classAttribute, className, onError, onLoad, ...props }: JSX.IntrinsicElements["img"]) {
  return (
    <img
      data-slot="avatar-image"
      className={cn("aspect-square size-full object-cover not-data-loaded:absolute not-data-loaded:invisible", classAttribute, className)}
      ref={image => {
        // A cached image can finish before hydration attaches the load handler.
        if (image) image.toggleAttribute("data-loaded", image.complete && image.naturalWidth > 0);
      }}
      onLoad={event => {
        event.currentTarget.toggleAttribute("data-loaded", true);
        onLoad?.(event);
      }}
      onError={event => {
        event.currentTarget.removeAttribute("data-loaded");
        onError?.(event);
      }}
      {...props}
    />
  );
}

export function AvatarFallback({ class: classAttribute, className, ...props }: JSX.IntrinsicElements["span"]) {
  return <span data-slot="avatar-fallback" className={cn("flex size-full items-center justify-center rounded-full bg-muted", classAttribute, className)} {...props} />;
}
