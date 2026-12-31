import { queueImageUrl } from "../queue-image-url";
import { useState } from "react";

import { AppIcon } from "../../../../shared/components/AppIcon";

export function QueueProductImage({ url, className = "h-12 w-12 rounded-lg border border-slate-200 dark:border-slate-700", imageClassName = "p-1" }: {
  readonly url?: string;
  readonly className?: string;
  readonly imageClassName?: string;
}): React.JSX.Element {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const canShowImage = Boolean(url && failedUrl !== url);
  return <span className={`flex shrink-0 items-center justify-center overflow-hidden ${className} ${canShowImage ? "bg-white" : "bg-slate-50 text-slate-400 dark:bg-slate-800"}`}>
    {canShowImage ? <img src={url ? queueImageUrl(url) : undefined} alt="" loading="lazy" className={`h-full w-full object-contain ${imageClassName}`} onError={() => setFailedUrl(url ?? null)} /> : <AppIcon name="image" className="h-6 w-6" />}
  </span>;
}
