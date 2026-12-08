import { prisma } from "@repopulse/db";

import { inviteStatus } from "@/lib/invites";
import type { InviteStatus } from "@/lib/invites";

/** An invite as the Access settings page sees it (never includes the token). */
export interface InviteView {
  id: string;
  note: string | null;
  status: InviteStatus;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
  createdBy: string;
  usedBy: { name: string | null; email: string; avatarUrl: string | null } | null;
}

export const inviteSelect = {
  id: true,
  note: true,
  expiresAt: true,
  usedAt: true,
  createdAt: true,
  createdBy: { select: { name: true, email: true } },
  usedBy: { select: { name: true, email: true, avatarUrl: true } },
} as const;

export const toInviteView = (
  invite: {
    id: string;
    note: string | null;
    expiresAt: Date;
    usedAt: Date | null;
    createdAt: Date;
    createdBy: { name: string | null; email: string };
    usedBy: { name: string | null; email: string; avatarUrl: string | null } | null;
  },
  now = new Date(),
): InviteView => ({
  ...invite,
  status: inviteStatus(invite, now),
  createdBy: invite.createdBy.name ?? invite.createdBy.email,
});

/** Newest first; capped so the page stays bounded. */
export const getInvites = async (): Promise<InviteView[]> => {
  const invites = await prisma.invite.findMany({
    select: inviteSelect,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const now = new Date();
  return invites.map((invite) => toInviteView(invite, now));
};

export const getMemberCount = async (): Promise<number> => await prisma.user.count();
