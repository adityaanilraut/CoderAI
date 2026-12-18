import { createJimp } from '@jimp/core';
import jpeg from '@jimp/js-jpeg';
import png from '@jimp/js-png';
import { methods as crop } from '@jimp/plugin-crop';
import { methods as resize } from '@jimp/plugin-resize';

type Plugins = [typeof crop, typeof resize];
type Formats = [typeof jpeg, typeof png];

export const MediaImage: ReturnType<typeof createJimp<Plugins, Formats>> = createJimp({
  formats: [jpeg, png],
  plugins: [crop, resize],
});
export type MediaImage = Awaited<ReturnType<typeof MediaImage.fromBuffer>>;
