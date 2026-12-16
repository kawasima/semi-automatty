import { generateGestureVideos } from './fake-video.js';

export default async function globalSetup(): Promise<void> {
  await generateGestureVideos();
}
