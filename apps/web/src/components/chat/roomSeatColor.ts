// Written out in full so Tailwind finds each class. One hue per seat letter, so a participant
// keeps their colour in the thread and in the sidebar for as long as they hold the seat.
const seatColors: Record<string, { text: string; fill: string }> = {
  A: { text: "text-discussion-sky", fill: "bg-discussion-sky" },
  B: { text: "text-discussion-teal", fill: "bg-discussion-teal" },
  C: { text: "text-discussion-amber", fill: "bg-discussion-amber" },
  D: { text: "text-discussion-rose", fill: "bg-discussion-rose" },
  E: { text: "text-discussion-violet", fill: "bg-discussion-violet" },
};

export const roomSeatTextClassName = (alias: string) => seatColors[alias]?.text;
export const roomSeatFillClassName = (alias: string) =>
  seatColors[alias]?.fill ?? "bg-muted-foreground";
