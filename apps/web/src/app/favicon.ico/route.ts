export const dynamic = "force-dynamic";

export const GET = (): Response =>
  new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "public, max-age=86400",
    },
  });
