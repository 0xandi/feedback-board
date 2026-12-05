// A board config for doctor tests: the test puts the board it wants checked on globalThis.
export const board = (globalThis as { __feedbackBoardDoctorTest?: unknown }).__feedbackBoardDoctorTest;
