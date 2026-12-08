import { cn } from "@/lib/utils";

/** GitHub owner avatar with an initial-letter fallback. */
export const RepoAvatar = ({
  src,
  name,
  className,
}: {
  src: string | null | undefined;
  name: string;
  className?: string;
}) => {
  const base = cn("size-9 shrink-0 rounded-md border bg-muted object-cover", className);
  if (src === null || src === undefined || src === "") {
    return (
      <span
        aria-hidden
        className={cn(
          base,
          "flex items-center justify-center text-sm font-semibold text-muted-foreground uppercase",
        )}
      >
        {name.charAt(0)}
      </span>
    );
  }
  /* oxlint-disable nextjs/no-img-element -- GitHub already sizes these avatars; they do not need the Next image optimizer. */
  return (
    <img
      src={src.includes("?") ? src : `${src}?s=80`}
      alt=""
      className={base}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
    />
  );
  /* oxlint-enable nextjs/no-img-element */
};
