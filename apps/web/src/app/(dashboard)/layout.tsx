import { Suspense } from "react";

import { AppSidebar } from "@/components/layout/app-sidebar";
import { TopNavbar } from "@/components/layout/top-navbar";
import { UnreadProvider } from "@/components/layout/unread-context";
import { SseListener } from "@/components/realtime/sse-listener";
import { getDepsSidebarInfo } from "@/server/deps-status";
import { getDashboardData } from "@/server/queries/feed";
import { requireUser } from "@/server/session";

const DashboardLayout = async ({ children }: LayoutProps<"/">) => {
  const user = await requireUser();
  const [data, dependencies] = await Promise.all([
    getDashboardData(user.id),
    getDepsSidebarInfo(user.id),
  ]);

  const sidebar = (
    <Suspense fallback={<div className="h-full" />}>
      <AppSidebar
        tags={data.tags}
        totalUnread={data.totalUnread}
        repositoryCount={data.subscriptions.length}
        isSuperAdmin={user.isSuperAdmin}
        dependencies={dependencies}
      />
    </Suspense>
  );

  return (
    <UnreadProvider
      tags={data.tags}
      totalUnread={data.totalUnread}
      unreadByRepository={data.unreadByRepository}
    >
      <div className="flex min-h-dvh">
        <SseListener />
        <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-sidebar-border bg-sidebar md:block">
          {sidebar}
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <TopNavbar
            user={{
              name: user.name,
              email: user.email,
              avatarUrl: user.avatarUrl,
              isSuperAdmin: user.isSuperAdmin,
            }}
            tags={data.tags}
            totalUnread={data.totalUnread}
            unreadByRepository={data.unreadByRepository}
            sidebar={sidebar}
          />
          <main className="min-w-0 flex-1 px-4 py-6 md:px-8">{children}</main>
        </div>
      </div>
    </UnreadProvider>
  );
};

export default DashboardLayout;
