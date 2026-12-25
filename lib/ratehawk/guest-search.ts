import { z } from "zod";

export const ratehawkTestCitizenships = [
  { value: "uz", label: "Uzbekistan" },
  { value: "us", label: "United States" },
] as const;

const roomSchema = z.object({
  adults: z.number().int().min(1).max(6),
  children: z.array(z.number().int().min(0).max(17)).max(4),
});

export const ratehawkGuestOccupancySchema = z.object({
  residency: z.enum(["uz", "us"]),
  rooms: z.array(roomSchema).min(1).max(2),
}).refine(({ rooms }) => rooms.reduce((sum, room) => sum + room.adults + room.children.length, 0) <= 10);

export type RatehawkGuestOccupancy = z.infer<typeof ratehawkGuestOccupancySchema>;

export function readRatehawkGuestOccupancy(query: Record<string, string | string[] | undefined>) {
  if (typeof query.rooms !== "string" || query.rooms.length > 300) return null;
  try {
    const result = ratehawkGuestOccupancySchema.safeParse({
      residency: query.citizenship,
      rooms: JSON.parse(query.rooms),
    });
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
