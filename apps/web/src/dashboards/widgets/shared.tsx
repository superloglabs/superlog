export function WidgetLoading() {
  return (
    <div className="flex h-full min-h-[120px] items-center justify-center font-mono text-[11px] text-subtle">
      loading…
    </div>
  );
}

export function WidgetEmpty() {
  return (
    <div className="flex h-full min-h-[120px] items-center justify-center font-mono text-[11px] text-subtle">
      no data
    </div>
  );
}

export function WidgetLoadError({
  message = "Unable to load widget data.",
  retrying,
  onRetry,
}: {
  message?: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 font-sans text-[11px]">
      <p role="alert" className="text-danger">
        {message}
      </p>
      <button
        type="button"
        className="rounded px-2 py-1 text-foreground underline disabled:text-subtle"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}
