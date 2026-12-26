import type { Metadata, Viewport } from "next";
import { Arimo, Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// For text on pages (`ANNOTATION_FONT_FAMILY`) on devices without Helvetica and
// Arial, most of all Android. Its letters are as wide as theirs, so the text
// ends where it does in the download. Others don't load it, so no preload.
const arimo = Arimo({
  variable: "--font-arimo",
  weight: "400",
  preload: false,
  adjustFontFallback: false,
});

// `viewportFit: "cover"` lets the app draw edge-to-edge on notched phones;
// the safe-area env() padding in globals.css keeps content out of the notch
// and home-indicator areas. Both are no-ops in regular desktop browsers.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  title: "PDF Page Editor — reorder, rotate, download",
  description:
    "Upload a PDF, reorder and rotate its pages entirely in your browser, then download the result. Your file never leaves your device.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} ${arimo.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-neutral-50 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
        {children}
      </body>
    </html>
  );
}
