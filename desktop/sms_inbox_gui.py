"""أداة SMS Inbox لويندوز.

تقرأ مفتاح SMSCode من apismscode.txt بجوار ملف EXE، ولا تحفظه في البرنامج.
"""
from __future__ import annotations

import json
import queue
import sys
import threading
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, ttk
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

API_BASE = "https://sms-inbox-azure.vercel.app/api/desktop"
TOKEN_FILENAME = "apismscode.txt"
REQUEST_TIMEOUT_SECONDS = 25


def application_directory() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


class ApiError(Exception):
    """خطأ آمن للعرض للمستخدم."""


def read_token() -> str:
    token_path = application_directory() / TOKEN_FILENAME
    try:
        token = token_path.read_text(encoding="utf-8-sig").strip()
    except FileNotFoundError as exc:
        raise ApiError(
            f"ملف المفتاح مش موجود. اعمل ملف اسمه {TOKEN_FILENAME} بجوار البرنامج:\n\n"
            f"{token_path}\n\nواكتب مفتاح SMSCode لوحده في سطر واحد."
        ) from exc
    except OSError:
        raise ApiError(f"تعذر قراءة الملف {TOKEN_FILENAME}.") from None
    if not token:
        raise ApiError(f"ملف {TOKEN_FILENAME} فاضي. اكتب مفتاح SMSCode داخله.")
    return token


def request_api(method: str, params: dict[str, str] | None = None,
                body: dict | None = None) -> dict:
    token = read_token()
    url = API_BASE
    if params:
        url += "?" + urlencode(params)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = Request(
        url,
        data=data,
        method=method,
        headers={
            "X-SMSCode-Token": token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            raw = response.read().decode("utf-8")
    except HTTPError as exc:
        try:
            parsed_error = json.loads(exc.read().decode("utf-8", errors="replace"))
            detail = parsed_error.get("error") if isinstance(parsed_error, dict) else None
        except (OSError, ValueError):
            detail = None
        raise ApiError(str(detail or f"السيرفر رجّع خطأ HTTP {exc.code}.")) from None
    except (URLError, TimeoutError, OSError):
        raise ApiError("تعذر الاتصال بالسيرفر. تأكد من الإنترنت وحاول مرة أخرى.") from None

    try:
        result = json.loads(raw)
    except (ValueError, TypeError):
        raise ApiError("السيرفر رجّع رد غير مفهوم. حاول مرة أخرى.") from None
    if not isinstance(result, dict):
        raise ApiError("السيرفر رجّع بيانات غير متوقعة.")
    if result.get("ok") is not True:
        raise ApiError(str(result.get("error") or "الطلب ما نجحش."))
    return result


def fetch_idr_to_usd_rate() -> tuple[Decimal, str]:
    request = Request(
        "https://api.frankfurter.dev/v2/rate/IDR/USD",
        headers={"Accept": "application/json"},
    )
    try:
        with urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (HTTPError, URLError, TimeoutError, OSError, ValueError):
        raise ApiError("تعذر تحميل سعر الصرف. تأكد من الإنترنت وحاول إعادة تحميل المنتجات.") from None

    try:
        rate = Decimal(str(payload["rate"]))
        rate_date = str(payload["date"])
    except (KeyError, TypeError, InvalidOperation):
        raise ApiError("مصدر سعر الصرف رجّع بيانات غير مفهومة.") from None
    if not rate.is_finite() or rate <= 0 or not rate_date:
        raise ApiError("سعر الصرف غير صالح. حاول إعادة تحميل المنتجات.")
    return rate, rate_date


class SmsInboxApp(tk.Tk):
    def __init__(self) -> None:
        super().__init__()
        self.title("أداة شراء أرقام SMS Inbox")
        self.geometry("760x500")
        self.minsize(650, 450)
        self.configure(padx=18, pady=16)

        self._events: queue.Queue[tuple[str, object]] = queue.Queue()
        self._busy = False
        self._countries: list[dict] = []
        self._services: list[dict] = []
        self._products: list[dict] = []
        self._usd_rate: Decimal | None = None
        self._rate_date = ""
        self._country_by_label: dict[str, dict] = {}
        self._service_by_label: dict[str, dict] = {}
        self._product_by_label: dict[str, dict] = {}

        self.country_var = tk.StringVar()
        self.service_var = tk.StringVar()
        self.product_var = tk.StringVar()
        self.status_var = tk.StringVar(value="جاري تحميل الدول...")
        self.result_var = tk.StringVar()

        style = ttk.Style(self)
        try:
            style.configure("TLabel", font=("Segoe UI", 10))
            style.configure("TButton", font=("Segoe UI", 10))
            style.configure("TLabelframe.Label", font=("Segoe UI", 10, "bold"))
        except tk.TclError:
            pass

        self._build_ui()
        self.after(100, self._drain_events)
        self._load_countries()

    def _build_ui(self) -> None:
        self.columnconfigure(0, weight=1)
        self.rowconfigure(1, weight=1)

        header = ttk.Frame(self)
        header.grid(row=0, column=0, sticky="ew", pady=(0, 12))
        header.columnconfigure(0, weight=1)
        ttk.Label(header, text="SMS Inbox", font=("Segoe UI", 18, "bold")).grid(
            row=0, column=0, sticky="e"
        )
        ttk.Label(
            header,
            text="اختار الدولة والخدمة والسعر، وبعدها اشتري رقم واحد.",
            anchor="e",
            justify="right",
        ).grid(row=1, column=0, sticky="ew", pady=(4, 0))

        selection = ttk.LabelFrame(self, text="اختيارات الرقم", padding=12)
        selection.grid(row=1, column=0, sticky="nsew")
        selection.columnconfigure(1, weight=1)

        ttk.Label(selection, text="الدولة", anchor="e").grid(row=0, column=0, sticky="e", padx=(0, 12), pady=7)
        self.country_box = ttk.Combobox(selection, textvariable=self.country_var, state="disabled", width=48)
        self.country_box.grid(row=0, column=1, sticky="ew", pady=7)
        self.country_box.bind("<<ComboboxSelected>>", self._on_country_selected)

        ttk.Label(selection, text="الخدمة", anchor="e").grid(row=1, column=0, sticky="e", padx=(0, 12), pady=7)
        self.service_box = ttk.Combobox(selection, textvariable=self.service_var, state="disabled", width=48)
        self.service_box.grid(row=1, column=1, sticky="ew", pady=7)
        self.service_box.bind("<<ComboboxSelected>>", self._on_service_selected)

        ttk.Label(selection, text="المنتج / السعر", anchor="e").grid(row=2, column=0, sticky="e", padx=(0, 12), pady=7)
        self.product_box = ttk.Combobox(selection, textvariable=self.product_var, state="disabled", width=48)
        self.product_box.grid(row=2, column=1, sticky="ew", pady=7)
        self.product_box.bind("<<ComboboxSelected>>", self._on_product_selected)

        ttk.Label(selection, textvariable=self.status_var, wraplength=650, anchor="e", justify="right").grid(
            row=3, column=0, columnspan=2, sticky="ew", pady=(10, 5)
        )
        buttons = ttk.Frame(selection)
        buttons.grid(row=4, column=0, columnspan=2, sticky="e", pady=(8, 0))
        self.refresh_button = ttk.Button(buttons, text="إعادة تحميل", command=self._load_countries)
        self.refresh_button.pack(side="left", padx=(0, 8))
        self.buy_button = ttk.Button(buttons, text="شراء رقم", command=self._confirm_purchase, state="disabled")
        self.buy_button.pack(side="left")

        output = ttk.LabelFrame(self, text="النتيجة", padding=12)
        output.grid(row=2, column=0, sticky="ew", pady=(14, 0))
        output.columnconfigure(0, weight=1)
        self.result_entry = ttk.Entry(output, textvariable=self.result_var, state="readonly", justify="left")
        self.result_entry.grid(row=0, column=0, sticky="ew", padx=(0, 8))
        self.copy_button = ttk.Button(output, text="نسخ", command=self._copy_result, state="disabled")
        self.copy_button.grid(row=0, column=1)
        ttk.Label(output, text="شكل النتيجة: number,apilink", anchor="e").grid(
            row=1, column=0, columnspan=2, sticky="ew", pady=(7, 0)
        )

    def _start_worker(self, event_name: str, operation) -> None:
        if self._busy:
            return
        self._set_busy(True)
        self.status_var.set("جاري الاتصال بالسيرفر...")

        def run() -> None:
            try:
                self._events.put((event_name, (True, operation())))
            except ApiError as exc:
                self._events.put((event_name, (False, str(exc))))
            except Exception:
                self._events.put((event_name, (False, "حصل خطأ غير متوقع. حاول مرة أخرى.")))

        threading.Thread(target=run, daemon=True).start()

    def _set_busy(self, busy: bool) -> None:
        self._busy = busy
        if busy:
            for box in (self.country_box, self.service_box, self.product_box):
                box.configure(state="disabled")
            self.refresh_button.configure(state="disabled")
            self.buy_button.configure(state="disabled")
        else:
            self.refresh_button.configure(state="normal")
            self._update_controls()

    def _update_controls(self) -> None:
        if self._busy:
            return
        self.country_box.configure(state="readonly" if self._countries else "disabled")
        self.service_box.configure(state="readonly" if self._services else "disabled")
        self.product_box.configure(state="readonly" if self._products else "disabled")
        selected_product = self._product_by_label.get(self.product_var.get())
        can_buy = selected_product and not self._is_unavailable(
            selected_product.get("available", selected_product.get("stock", selected_product.get("quantity")))
        )
        self.buy_button.configure(state="normal" if can_buy else "disabled")

    def _load_countries(self) -> None:
        self._start_worker("countries", lambda: request_api("GET", {"action": "countries"}))

    def _on_country_selected(self, _event=None) -> None:
        country = self._country_by_label.get(self.country_var.get())
        self._services = []
        self._products = []
        self._service_by_label.clear()
        self._product_by_label.clear()
        self.service_var.set("")
        self.product_var.set("")
        self.service_box["values"] = ()
        self.product_box["values"] = ()
        if country:
            self._start_worker("services", lambda: request_api("GET", {
                "action": "services", "country_id": str(country["id"])
            }))
        self._update_controls()

    def _on_service_selected(self, _event=None) -> None:
        country = self._country_by_label.get(self.country_var.get())
        service = self._service_by_label.get(self.service_var.get())
        self._products = []
        self._product_by_label.clear()
        self.product_var.set("")
        self.product_box["values"] = ()
        if country and service:
            platform_id = service.get("id") if service.get("id") is not None else service.get("platform_id")

            def load_products():
                products_response = request_api("GET", {
                    "action": "products",
                    "country_id": str(country["id"]),
                    "platform_id": str(platform_id),
                })
                exchange_rate, rate_date = fetch_idr_to_usd_rate()
                return {
                    "data": products_response.get("data"),
                    "exchange_rate": exchange_rate,
                    "exchange_rate_date": rate_date,
                }

            self._start_worker("products", load_products)
        self._update_controls()

    def _on_product_selected(self, _event=None) -> None:
        product = self._product_by_label.get(self.product_var.get())
        if product:
            available = product.get("available", product.get("stock", product.get("quantity")))
            if self._is_unavailable(available):
                self.status_var.set("المنتج غير متاح حاليًا.")
            else:
                self.status_var.set("راجع السعر، ثم اضغط شراء رقم.")
        self._update_controls()

    def _drain_events(self) -> None:
        try:
            while True:
                name, result = self._events.get_nowait()
                self._handle_event(name, result)
        except queue.Empty:
            pass
        self.after(100, self._drain_events)

    def _handle_event(self, name: str, result) -> None:
        self._set_busy(False)
        success, payload = result
        if not success:
            self.status_var.set("الطلب ما نجحش.")
            messagebox.showerror("SMS Inbox", payload, parent=self)
            return

        values = payload.get("data")
        if name == "countries":
            if not isinstance(values, list):
                self.status_var.set("تعذر قراءة قائمة الدول.")
                return
            self._countries = [item for item in values if isinstance(item, dict)]
            self._country_by_label = {self._country_label(item): item for item in self._countries}
            labels = list(self._country_by_label)
            self.country_box["values"] = labels
            self._services = []
            self._products = []
            self.service_box["values"] = ()
            self.product_box["values"] = ()
            self.service_var.set("")
            self.product_var.set("")
            self.status_var.set("اختار الدولة." if labels else "مفيش دول متاحة حاليًا.")
        elif name == "services":
            if not isinstance(values, list):
                self.status_var.set("تعذر قراءة قائمة الخدمات.")
                return
            self._services = [item for item in values if isinstance(item, dict)]
            self._service_by_label = {
                str(item.get("name", item.get("title", ""))): item for item in self._services
            }
            self.service_box["values"] = list(self._service_by_label)
            self.status_var.set("اختار الخدمة." if self._services else "مفيش خدمات متاحة للدولة دي.")
        elif name == "products":
            if not isinstance(values, list):
                self.status_var.set("تعذر قراءة المنتجات والأسعار.")
                return
            rate = payload.get("exchange_rate")
            if not isinstance(rate, Decimal) or not rate.is_finite() or rate <= 0:
                self.status_var.set("تعذر تحميل سعر الصرف؛ أعد تحميل المنتجات.")
                return
            self._usd_rate = rate
            self._rate_date = str(payload.get("exchange_rate_date") or "")
            self._products = [item for item in values if isinstance(item, dict)]
            self._product_by_label = {self._product_label(item): item for item in self._products}
            self.product_box["values"] = list(self._product_by_label)
            self.status_var.set(
                f"الأسعار بالدولار حسب سعر صرف مرجعي بتاريخ {self._rate_date}. اختار المنتج."
                if self._products else "مفيش منتجات متاحة للخدمة دي."
            )
        elif name == "buy":
            order = payload.get("order")
            share_url = payload.get("shareUrl")
            if not isinstance(order, dict) or not order.get("phone_number") or not isinstance(share_url, str):
                self.status_var.set("رد الشراء غير مكتمل.")
                messagebox.showerror("SMS Inbox", "السيرفر ما رجعش رقم ورابط API.", parent=self)
                return
            self.result_var.set(f"{order['phone_number']},{share_url}")
            self.copy_button.configure(state="normal")
            self.status_var.set("تم شراء الرقم بنجاح.")
            self._update_controls()
            messagebox.showinfo("تم الشراء", "رقمك ورابط الـAPI جاهزين في مربع النتيجة.", parent=self)
            return
        self._update_controls()

    @staticmethod
    def _country_label(item: dict) -> str:
        emoji = item.get("emoji", item.get("flag", ""))
        name = str(item.get("name", item.get("title", "")))
        return f"{emoji} {name}".strip() if emoji else name

    def _format_usd(self, price) -> str:
        if self._usd_rate is None:
            return "السعر بالدولار غير متاح"
        try:
            idr_amount = Decimal(str(price))
            usd_amount = (idr_amount * self._usd_rate).quantize(
                Decimal("0.01"), rounding=ROUND_HALF_UP
            )
        except (InvalidOperation, TypeError, ValueError):
            return "السعر بالدولار غير متاح"
        if not idr_amount.is_finite() or idr_amount < 0:
            return "السعر بالدولار غير متاح"
        return f"${usd_amount:,.2f} USD"

    def _product_label(self, item: dict) -> str:
        name = str(item.get("name", item.get("title", "")))
        price = item.get("price", item.get("cost"))
        available = item.get("available", item.get("stock", item.get("quantity")))
        text = f"{name} — {self._format_usd(price)}" if price is not None else name
        if available is not None:
            text += f" — المتاح: {available}"
        if SmsInboxApp._is_unavailable(available):
            text += " (غير متاح)"
        return text

    @staticmethod
    def _is_unavailable(value) -> bool:
        if value is False:
            return True
        if isinstance(value, (int, float)):
            return value <= 0
        if isinstance(value, str):
            try:
                return float(value.strip()) <= 0
            except ValueError:
                return False
        return False

    def _confirm_purchase(self) -> None:
        product = self._product_by_label.get(self.product_var.get())
        if not product:
            messagebox.showwarning("اختار منتج", "اختار منتج الأول.", parent=self)
            return
        available = product.get("available", product.get("stock", product.get("quantity")))
        if self._is_unavailable(available):
            messagebox.showwarning("غير متاح", "المنتج ده مش متاح حاليًا.", parent=self)
            return
        price = product.get("price", product.get("cost", "غير محدد"))
        product_name = product.get("name", product.get("title", "المنتج المختار"))
        price_usd = self._format_usd(price)
        confirmed = messagebox.askyesno(
            "تأكيد الشراء",
            f"هتشتري رقم واحد لخدمة {product_name}.\n\n"
            f"السعر التقريبي: {price_usd}\n"
            f"سعر الصرف المرجعي بتاريخ: {self._rate_date}\n"
            "الخصم الفعلي يحدده SMSCode وقد يختلف.\n\nتأكيد الشراء؟",
            icon="warning",
            parent=self,
        )
        if not confirmed:
            return
        product_id = product.get("id") if product.get("id") is not None else product.get("product_id")
        if product_id is None:
            messagebox.showerror("SMS Inbox", "المنتج المختار مفيهوش Product ID.", parent=self)
            return
        self._start_worker("buy", lambda: request_api("POST", {"action": "buy"}, {"product_id": product_id}))

    def _copy_result(self) -> None:
        value = self.result_var.get()
        if not value:
            return
        self.clipboard_clear()
        self.clipboard_append(value)
        self.update_idletasks()
        self.status_var.set("تم نسخ الرقم ورابط الـAPI.")


if __name__ == "__main__":
    app = SmsInboxApp()
    app.mainloop()
