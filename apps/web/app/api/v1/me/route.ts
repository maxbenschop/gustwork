import { api, json } from "@/lib/api";

export const GET = api(async (actor) => json({ id: actor.id, name: actor.name, email: actor.email, role: actor.role.name }));
