# KUCHIPOO Dark Pro — Order Processing Module

This update adds a Uniware order-processing workspace to the existing Dark Pro dashboard.

## Included
- Fetch shipping packages from Uniware for CREATED, PACKED and READY_TO_SHIP statuses.
- Fetch package details and show order code, package code, channel, SKU lines, status and AWB.
- For CREATED packages, an explicit confirmation is required before calling Uniware `createInvoiceAndGenerateLabel`.
- For PACKED packages, download the existing shipping label PDF through Uniware `oms/shipment/show`.
- READY_TO_SHIP shipments are listed for operational visibility.
- Credentials remain server-side; no token/password is sent to the browser.

## Uniware requirements
- Existing Vercel environment variables are reused: `UNIWARE_BASE_URL`, `UNIWARE_USERNAME`, `UNIWARE_PASSWORD`, `UNIWARE_CLIENT_ID`, and `UNIWARE_FACILITY_CODE` (or existing tenant fallback).
- Uniware documentation says the required shipping provider's AWB generation must be configured as List/API for `createInvoiceAndGenerateLabel`.
- The create invoice + label action changes shipment state toward READY_TO_SHIP. It is never run automatically; the user must confirm each package.
- Package list currently caps details at 100 packages per selected status per request to avoid excessive Vercel runtime. Use Uniware for larger batch workflows.

## Deploy
Extract this ZIP and upload its root contents to the same GitHub repository/Vercel project used by the Dark Pro dashboard. Do not create a new Vercel project if you want to retain its environment variables.

## Not yet included
Manifest creation/closing and dispatch are not wired into this first module. Those are separate state-changing operations and should be added after validating package listing and label generation against the KUCHIPOO tenant.
