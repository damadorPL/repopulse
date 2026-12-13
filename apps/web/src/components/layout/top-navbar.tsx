"use client";

import {
  BellIcon,
  BellRingIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MenuIcon,
  PlusIcon,
  SearchIcon,
  ShieldIcon,
  XIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useEffectEvent, useRef, useState, useTransition } from "react";
import type { ReactNode } from "react";

import { RepoAvatar } from "@/components/feed/repo-avatar";
import { useOptionalUnread } from "@/components/layout/unread-context";
import { AddRepoModal } from "@/components/modals/add-repo-modal";
import { ThemeSwitcher } from "@/components/theme/theme-switcher";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { SubmitButton } from "@/components/ui/submit-button";
import { feedHref, MAX_SEARCH_LENGTH, parseFeedFilters, PARAM } from "@/lib/feed-filters";
import { useUrlSearchSync } from "@/lib/use-url-search-sync";
import { signOutAction } from "@/server/actions/auth";
import type { TagPill, UnreadByRepository } from "@/server/queries/feed";

const SEARCH_DEBOUNCE_MS = 300;

/**
 * Watches route transitions only while the mobile menu sheet is open so `TopNavbar` itself does not
 * subscribe to `useSearchParams()` and re-render whenever `?release=` toggles.
 */
const MobileMenuRouteWatcher = ({ onRouteChange }: { onRouteChange: () => void }) => {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const location = `${pathname}?${searchParams.toString()}`;
  const prevLocationRef = useRef(location);
  const handleRouteChange = useEffectEvent(onRouteChange);

  useEffect(() => {
    if (location !== prevLocationRef.current) {
      prevLocationRef.current = location;
      handleRouteChange();
    }
  }, [location]);

  return null;
};

export const TopNavbar = ({
  user,
  tags,
  totalUnread,
  unreadByRepository,
  sidebar,
}: {
  user: { name: string | null; email: string; avatarUrl: string | null; isSuperAdmin: boolean };
  tags: TagPill[];
  totalUnread: number;
  unreadByRepository: UnreadByRepository[];
  /** Sidebar content, shown in a drawer below the `md` breakpoint. */
  sidebar: ReactNode;
}) => {
  const unread = useOptionalUnread();
  const activeTotalUnread = unread?.totalUnread ?? totalUnread;
  const activeUnreadByRepository = unread?.unreadByRepository ?? unreadByRepository;
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur-sm supports-backdrop-filter:bg-background/70 md:gap-3 md:px-6">
      {menuOpen ? (
        <Suspense fallback={null}>
          <MobileMenuRouteWatcher
            onRouteChange={() => {
              setMenuOpen(false);
            }}
          />
        </Suspense>
      ) : null}
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetTrigger asChild>
          <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label="Open menu">
            <MenuIcon />
          </Button>
        </SheetTrigger>
        <SheetContent side="left" className="w-72 bg-sidebar p-0" aria-describedby={undefined}>
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          {sidebar}
        </SheetContent>
      </Sheet>

      <Suspense fallback={<div className="h-9 w-full max-w-md" />}>
        <SearchBox />
      </Suspense>

      <div className="ml-auto flex items-center gap-1.5 md:gap-2">
        <UnreadBell totalUnread={activeTotalUnread} unreadByRepository={activeUnreadByRepository} />

        <AddRepoModal tags={tags}>
          <Button size="sm">
            <PlusIcon />
            <span className="hidden sm:inline">Add Repo</span>
            <span className="sr-only sm:hidden">Add repository</span>
          </Button>
        </AddRepoModal>

        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="rounded-full outline-hidden focus-visible:ring-[3px] focus-visible:ring-ring/50"
              aria-label="Account"
            >
              <RepoAvatar
                src={user.avatarUrl}
                name={user.name ?? user.email}
                className="size-8 rounded-full"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-60 p-2">
            <div className="px-2 py-1.5">
              <p className="truncate text-sm font-medium">{user.name ?? "Signed in"}</p>
              <p className="truncate text-xs text-muted-foreground">{user.email}</p>
              {user.isSuperAdmin ? (
                <p className="mt-1 text-[11px] font-medium text-muted-foreground">Super admin</p>
              ) : null}
            </div>
            <PopoverClose asChild>
              <Button asChild variant="ghost" size="sm" className="w-full justify-start">
                <Link href="/settings/notifications" prefetch={false}>
                  <BellRingIcon />
                  Notification settings
                </Link>
              </Button>
            </PopoverClose>
            {user.isSuperAdmin ? (
              <PopoverClose asChild>
                <Button asChild variant="ghost" size="sm" className="w-full justify-start">
                  <Link href="/admin" prefetch={false}>
                    <ShieldIcon />
                    Admin panel
                  </Link>
                </Button>
              </PopoverClose>
            ) : null}
            <ThemeSwitcher className="-mx-2 my-1 border-y px-4 py-2" />
            <form action={signOutAction}>
              <SubmitButton
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                idleIcon={<LogOutIcon />}
                pendingLabel="Signing out…"
              >
                Sign out
              </SubmitButton>
            </form>
          </PopoverContent>
        </Popover>
      </div>
    </header>
  );
};

/**
 * Feed search. On the feed it filters as you type (debounced `router.replace`, so typing
 * doesn't flood history); elsewhere Enter jumps to the feed with the query.
 */
const SearchBox = () => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlQuery = searchParams.get(PARAM.q) ?? "";
  const { value, setValue, recordPush, schedulePush, cancelPush } = useUrlSearchSync(urlQuery);
  const [pending, startTransition] = useTransition();
  const onFeed = pathname === "/";

  const navigate = (query: string, mode: "push" | "replace") => {
    const trimmed = recordPush(query);
    const filters = onFeed
      ? parseFeedFilters(searchParams)
      : { onlyUnread: false, sort: "newest" as const };
    const href = feedHref({ ...filters, searchQuery: trimmed || undefined });
    startTransition(() => {
      if (mode === "push") {
        router.push(href);
      } else {
        router.replace(href, { scroll: false });
      }
    });
  };

  const onChange = (next: string) => {
    setValue(next);
    if (onFeed) {
      schedulePush(SEARCH_DEBOUNCE_MS, () => {
        navigate(next, "replace");
      });
    } else {
      cancelPush();
    }
  };

  return (
    <form
      role="search"
      className="relative w-full max-w-md"
      onSubmit={(event) => {
        event.preventDefault();
        cancelPush();
        navigate(value, onFeed ? "replace" : "push");
      }}
    >
      <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        placeholder="Search repos, tags, release notes…"
        aria-label="Search releases"
        maxLength={MAX_SEARCH_LENGTH}
        className="h-9 pr-12 pl-8 [&::-webkit-search-cancel-button]:hidden"
      />
      <div className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-1">
        {pending ? (
          <LoaderCircleIcon
            className="size-3.5 text-muted-foreground motion-safe:animate-spin"
            aria-hidden
          />
        ) : null}
        {value ? (
          <button
            type="button"
            onClick={() => {
              cancelPush();
              setValue("");
              if (onFeed) {
                navigate("", "replace");
              }
            }}
            className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            aria-label="Clear search"
          >
            <XIcon className="size-3.5" />
          </button>
        ) : null}
      </div>
    </form>
  );
};

const UnreadBell = ({
  totalUnread,
  unreadByRepository,
}: {
  totalUnread: number;
  unreadByRepository: UnreadByRepository[];
}) => {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="relative"
          aria-label={`${totalUnread} unread releases`}
        >
          <BellIcon />
          {totalUnread > 0 ? (
            <span
              data-testid="unread-counter"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-unread px-1 text-[10px] leading-none font-semibold text-white tabular-nums"
            >
              {totalUnread > 99 ? "99+" : totalUnread}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <p className="text-sm font-medium">Unread releases</p>
          <span className="text-xs text-muted-foreground tabular-nums">{totalUnread}</span>
        </div>
        {unreadByRepository.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            You&apos;re all caught up.
          </p>
        ) : (
          <ul className="max-h-80 overflow-y-auto p-1">
            {unreadByRepository.map((repo) => (
              <li key={repo.repositoryId}>
                <Link
                  href={feedHref({ repositoryId: repo.repositoryId, onlyUnread: true })}
                  prefetch={false}
                  onClick={() => {
                    setOpen(false);
                  }}
                  className="flex items-center gap-3 rounded-md px-3 py-2 text-sm hover:bg-accent"
                >
                  <RepoAvatar src={repo.avatarUrl} name={repo.fullName} className="size-6" />
                  <span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
                  <span className="rounded-full bg-unread/15 px-1.5 py-0.5 text-[11px] font-medium text-unread tabular-nums">
                    {repo.unreadCount}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {totalUnread > 0 ? (
          <div className="border-t p-1">
            <Link
              href={feedHref({ onlyUnread: true })}
              prefetch={false}
              onClick={() => {
                setOpen(false);
              }}
              className="block rounded-md px-3 py-2 text-center text-sm font-medium hover:bg-accent"
            >
              View all unread
            </Link>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
};
