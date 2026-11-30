"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";

export const signOutAction = async (): Promise<void> => {
  await auth.api.signOut({ headers: await headers() });
  redirect("/login");
};
