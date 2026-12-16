import type { Metadata } from "next";
import "leaflet/dist/leaflet.css";
import "./globals.css";
import "./route-diff.css";
import "./session.css";
import "./panels.css";
import "./theme.css";

export const metadata: Metadata = {
  title: "ReliefGrid · Response Command",
  description: "Emergency response and supply coordination demo",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
