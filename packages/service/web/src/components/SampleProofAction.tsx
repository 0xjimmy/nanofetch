import { GlassActionButton } from "@/components/liquid-glass/glass-action-button";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../lib/api.ts";
import { Alert, AlertDescription } from "./ui/alert.tsx";

export function SampleProofAction({ onOpen }: { onOpen: (signal: AbortSignal) => Promise<void> }) {
  const current = useRef<AbortController>(null);
  const [error, setError] = useState<string>();
  useEffect(() => () => current.current?.abort(), []);

  async function open() {
    setError(undefined);
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      await onOpen(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(errorMessage(err));
      }
      throw err;
    }
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <GlassActionButton
        material="tinted"
        size="lg"
        className="bg-primary text-primary-foreground"
        pendingLabel="Opening"
        successLabel="Opened"
        errorLabel="Try again"
        resetAfter={2200}
        onAction={open}
      >
        Open a sample proof
      </GlassActionButton>
      {error && (
        <Alert variant="destructive" className="max-w-sm text-left">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
