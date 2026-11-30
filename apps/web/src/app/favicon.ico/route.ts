export const dynamic = "force-dynamic";

export function GET(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "public, max-age=86400",
    },
  });
}
