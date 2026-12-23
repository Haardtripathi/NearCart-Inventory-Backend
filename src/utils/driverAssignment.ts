/** One driver's turn on an order: a later assignment, even of the same driver, has another key. */
export const driverAssignmentKey = (assignedAt: Date | null) => assignedAt?.getTime().toString() ?? "unrecorded";
