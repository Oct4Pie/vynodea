// SPDX-License-Identifier: Apache-2.0
export type JsonRecord = Record<string, any>;
export type RouteScreen = string;
export type DomChild = Node | string | null | undefined | false;
export type ButtonLike = HTMLElement & { disabled?: boolean };
export type LoadingTarget = EventTarget | Element | HTMLElement | null;
