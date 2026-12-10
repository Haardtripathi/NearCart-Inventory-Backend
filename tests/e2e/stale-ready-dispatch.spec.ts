// The automatic-dispatch age cap (STALE_READY_ORDER_MAX_AGE_MS, 24 h) used to be measured from
// the order's createdAt. Found on a real phone 2026-12-11:
//  1. "Find a driver" (POST /sales-orders/:id/dispatch, NEARCART) on an order placed more than a
//     day ago could never assign — the dispatch run never loaded it — and always alerted "Driver
//     auto-assignment failed".
//  2. An order confirmed, then marked ready more than a day after it was placed, was never
//     dispatched at all.
// Now: the cap runs from readyAt (createdAt for older rows), and an explicit shop request always
// considers that one order whatever its age. Automatic dispatch still leaves stale orders alone.
import request from "supertest";
import { describe, expect, it } from "vitest";

import { app } from "../../src/app";
import { prisma } from "../../src/config/prisma";
import { runDispatch } from "../../src/modules/dispatch/dispatch.service";
import { getSuperAdminToken } from "../helpers/auth";
import {
  confirmSalesOrder,
  createOrgWithGeoBranch,
  createSalesOrder,
  createTestVariant,
  markSalesOrderReady,
  setDeliveryAddressCoords,
} from "../helpers/catalog";
import { setupVerifiedDriver } from "../helpers/driver";
import { offsetCoords, type LatLng } from "../helpers/geo";

// Dedicated to this file so its drivers never match another spec's orders. Thiruvananthapuram.
const ORIGIN = { lat: 8.5241, lng: 76.9366 };
// A second spot of this file's own, 60 km north (beyond DRIVER_MATCH_RADIUS_KM of ORIGIN), for
// scenarios that need nobody in range.
const NO_DRIVER_SPOT = offsetCoords(ORIGIN, { north: 60, east: 0 });

const HOURS = 60 * 60 * 1000;

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

/** A confirmed staff order with a delivery address, at `spot`. */
async function confirmedOrder(token: string, spot: LatLng) {
  const { organizationId, branchId } = await createOrgWithGeoBranch(token, { latitude: spot.lat, longitude: spot.lng });
  const item = await createTestVariant(token, organizationId);
  const orderId = await createSalesOrder(token, organizationId, branchId, item);
  const drop = offsetCoords(spot, { north: 1.5, east: 0 });
  await setDeliveryAddressCoords(orderId, { latitude: drop.lat, longitude: drop.lng });
  await confirmSalesOrder(token, organizationId, orderId);
  return { organizationId, branchId, orderId };
}

/** Puts an order into READY-with-no-driver as if it had been packed (and placed) `hoursAgo` ago. */
async function makeReadyAndUnassigned(orderId: string, hoursAgo: number) {
  const at = new Date(Date.now() - hoursAgo * HOURS);
  await prisma.salesOrder.update({
    where: { id: orderId },
    data: { status: "READY", readyAt: at, createdAt: at, driverDispatchMode: "NEARCART", assignedDriverId: null },
  });
}

async function findADriver(token: string, organizationId: string, orderId: string) {
  return request(app)
    .post(`/api/sales-orders/${orderId}/dispatch`)
    .set("Authorization", `Bearer ${token}`)
    .set("x-organization-id", organizationId)
    .send({ dispatchMode: "NEARCART" });
}

async function latestAutoAssignAlert(organizationId: string) {
  return prisma.notificationLog.findFirst({
    where: { organizationId, type: "ORDER_AUTOASSIGN_FAILED" },
    orderBy: { createdAt: "desc" },
  });
}

describe("stale READY orders and dispatch", () => {
  it("'Find a driver' assigns an order packed more than a day ago; automatic dispatch still leaves it alone", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, orderId } = await confirmedOrder(token, ORIGIN);
    await makeReadyAndUnassigned(orderId, 30);

    // A free driver comes online right next to the shop (this fires a dispatch run of its own).
    const near = offsetCoords(ORIGIN, { north: 0.5, east: 0 });
    const driver = await setupVerifiedDriver(token, { latitude: near.lat, longitude: near.lng });
    await settle();

    // Automatic dispatch (driver online, the tick) must not hand a day-old order to a driver.
    await runDispatch("tick");
    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).assignedDriverId).toBeNull();

    // The shop explicitly asks: this order is considered whatever its age.
    const response = await findADriver(token, organizationId, orderId);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.assignedDriverId).toBe(driver.driverId);
    await settle();
    expect(await latestAutoAssignAlert(organizationId)).toBeNull();
  });

  it("an order placed more than a day ago but marked ready now is dispatched like any other", async () => {
    const token = await getSuperAdminToken();
    const { organizationId, orderId } = await confirmedOrder(token, ORIGIN);
    // Placed 30 h ago, confirmed later, packed now.
    await prisma.salesOrder.update({ where: { id: orderId }, data: { createdAt: new Date(Date.now() - 30 * HOURS) } });

    const near = offsetCoords(ORIGIN, { north: 0, east: 0.5 });
    const driver = await setupVerifiedDriver(token, { latitude: near.lat, longitude: near.lng });
    await settle();

    const ready = await markSalesOrderReady(token, organizationId, orderId);
    expect(ready.status).toBe("READY");
    expect(ready.assignedDriverId).toBe(driver.driverId);
    await settle();
    expect(await latestAutoAssignAlert(organizationId)).toBeNull();
  });

  it("the dispatch tick picks up a recently packed order even though it was placed long ago", async () => {
    const token = await getSuperAdminToken();
    const { orderId } = await confirmedOrder(token, ORIGIN);
    await prisma.salesOrder.update({
      where: { id: orderId },
      data: {
        status: "READY",
        readyAt: new Date(Date.now() - 2 * 60_000),
        createdAt: new Date(Date.now() - 30 * HOURS),
        driverDispatchMode: "NEARCART",
      },
    });

    const near = offsetCoords(ORIGIN, { north: -0.5, east: 0 });
    const driver = await setupVerifiedDriver(token, { latitude: near.lat, longitude: near.lng });
    await settle();
    await runDispatch("tick");

    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).assignedDriverId).toBe(driver.driverId);
  });

  it("a shop request that arrives while a dispatch run is already in progress still covers its order", async () => {
    const token = await getSuperAdminToken();
    const { orderId } = await confirmedOrder(token, ORIGIN);
    await makeReadyAndUnassigned(orderId, 30);

    const near = offsetCoords(ORIGIN, { north: 0, east: -0.5 });
    const driver = await setupVerifiedDriver(token, { latitude: near.lat, longitude: near.lng });
    await settle();

    // The first run has already read the waiting orders when the request joins it.
    const inProgress = runDispatch("tick");
    const requested = runDispatch("re-dispatch", { orderIds: [orderId] });
    await Promise.all([inProgress, requested]);

    expect((await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).assignedDriverId).toBe(driver.driverId);
  });

  it("the no-driver alert only promises to keep looking while dispatch will actually retry the order", async () => {
    const token = await getSuperAdminToken();

    const fresh = await confirmedOrder(token, NO_DRIVER_SPOT);
    await makeReadyAndUnassigned(fresh.orderId, 1);
    expect((await findADriver(token, fresh.organizationId, fresh.orderId)).status).toBe(200);

    const stale = await confirmedOrder(token, NO_DRIVER_SPOT);
    await makeReadyAndUnassigned(stale.orderId, 30);
    expect((await findADriver(token, stale.organizationId, stale.orderId)).status).toBe(200);
    await settle();

    const freshAlert = await latestAutoAssignAlert(fresh.organizationId);
    expect(freshAlert?.body).toContain("We'll keep looking");

    const staleAlert = await latestAutoAssignAlert(stale.organizationId);
    expect(staleAlert?.body).not.toContain("We'll keep looking");
    expect(staleAlert?.body).toContain("Find a driver");
  });
});
