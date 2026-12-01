import { useEffect, useState } from 'react';
import { View } from 'react-native';
import type { ArtworkProps } from './EmptyStateArtwork';
import { ThemedIllustration } from './ThemedIllustration';

export function EmptyStateArtwork({ art, size }: ArtworkProps) {
  const [svg, setSvg] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    // Load geometry only when an empty state is displayed. The browser can cache the SVG asset.
    void fetch(`/illustrations/${art}.svg`, { signal: controller.signal })
      .then((response) => (response.ok ? response.text() : ''))
      .then((xml) => {
        if (!controller.signal.aborted && /^\s*<svg[\s>]/.test(xml)) {
          // SvgXml needs concrete fills. The editable asset also carries CSS for standalone use.
          setSvg(xml.replace(/ style="fill:color-mix\([^"]*\)"/g, ''));
        }
      })
      .catch(() => {
        // The title and action remain usable if a device is offline.
      });
    return () => controller.abort();
  }, [art]);

  return svg ? (
    <ThemedIllustration svg={svg} size={size} />
  ) : (
    <View aria-hidden style={{ width: size, height: size }} />
  );
}
