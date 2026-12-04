export function publicDownloadBase(origin: string): string {
  if (origin === "__ADC_PUBLIC_ORIGIN__") return "__ADC_DOWNLOAD_BASE__";
  return origin === "https://adc.zioon.tech"
    ? "https://downloads.zioon.tech/adc"
    : `${origin}/downloads`;
}
