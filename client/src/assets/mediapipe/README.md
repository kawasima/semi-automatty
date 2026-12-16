# MediaPipe model

`gesture_recognizer.task` is bundled so that hand gesture approval works without access to Google Cloud Storage, for example on a closed network.

| | |
|---|---|
| Source | https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task |
| SHA-256 | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` |
| Model card | https://ai.google.dev/edge/mediapipe/solutions/vision/gesture_recognizer |
| License | Apache License 2.0 |

To update it, download the new version, replace the file, update the SHA-256 above, and run `npm run test:e2e`: the gesture tests check that a thumbs-up approves a command and that other hand shapes do not.

`LICENSE` is the Apache License 2.0 text that the model is distributed under, as shipped with `@mediapipe/tasks-vision`.
