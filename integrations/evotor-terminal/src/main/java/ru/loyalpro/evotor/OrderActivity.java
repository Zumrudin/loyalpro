package ru.loyalpro.evotor;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.math.BigDecimal;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import ru.evotor.framework.core.IntegrationManagerFuture;
import ru.evotor.framework.core.action.command.open_receipt_command.OpenSellReceiptCommand;
import ru.evotor.framework.core.action.event.receipt.changes.position.PositionAdd;
import ru.evotor.framework.core.action.event.receipt.changes.receipt.SetExtra;
import ru.evotor.framework.inventory.InventoryApi;
import ru.evotor.framework.inventory.ProductItem;
import ru.evotor.framework.inventory.ProductType;
import ru.evotor.framework.navigation.NavigationApi;
import ru.evotor.framework.receipt.Position;
import ru.evotor.framework.receipt.Receipt;
import ru.evotor.framework.receipt.ReceiptApi;

public class OrderActivity extends Activity {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private LinearLayout layout;
    private Button receive, open;
    private TextView status;
    private String secret;
    private JSONObject draft;
    private final List<PositionAdd> positions = new ArrayList<>();

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        android.content.SharedPreferences prefs = getPreferences(MODE_PRIVATE);
        secret = prefs.getString("installationSession", null);
        if (secret == null) {
            String previous = state == null ? null : state.getString("session");
            secret = previous != null ? previous : UUID.randomUUID().toString().replace("-", "");
            if (!prefs.edit().putString("installationSession", secret).commit()) {
                android.widget.Toast.makeText(this, "Не удалось сохранить привязку кассы.", android.widget.Toast.LENGTH_LONG).show();
                finish();
                return;
            }
        }
        ScrollView scroll = new ScrollView(this);
        layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(getResources().getDisplayMetrics().density * 16);
        layout.setPadding(padding, padding, padding, padding);
        scroll.addView(layout);
        setContentView(scroll);
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(secret.getBytes(StandardCharsets.US_ASCII));
            StringBuilder code = new StringBuilder();
            for (int i = 0; i < 8; i++) {
                if (i > 0 && i % 2 == 0) code.append(' ');
                code.append(String.format(Locale.ROOT, "%02X", digest[i] & 255));
            }
            text("Постоянный код этой кассы", 16);
            text(code.toString(), 26);
        } catch (Exception e) { finish(); return; }
        receive = button("Получить заказ");
        open = button("Открыть в продаже");
        open.setEnabled(false);
        status = text("Введите код в тестовом заказе dev LoyalPro, затем получите заказ здесь.", 17);
        receive.setOnClickListener(v -> load());
        open.setOnClickListener(v -> new AlertDialog.Builder(this)
            .setMessage("Открыть позиции на свободной кассе? Для теста остановитесь до оплаты.")
            .setNegativeButton("Отмена", null).setPositiveButton("Открыть", (d,w) -> openDraft()).show());
    }
    private TextView text(String value, int size) {
        TextView view = new TextView(this);
        view.setTextSize(size); view.setText(value); layout.addView(view); return view;
    }
    private Button button(String value) {
        Button view = new Button(this); view.setText(value); layout.addView(view); return view;
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state); state.putString("session", secret);
    }
    @Override protected void onDestroy() { worker.shutdownNow(); super.onDestroy(); }

    private JSONObject fetchDraft() throws Exception {
        HttpsURLConnection http = (HttpsURLConnection) new URL("https://dev.zumrudin.ru/api/evotor-pilot/receive").openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setConnectTimeout(12000); http.setReadTimeout(15000);
            byte[] payload = new JSONObject().put("session", secret).put("markProtocol", 2).toString().getBytes(StandardCharsets.UTF_8);
            http.setRequestMethod("POST"); http.setDoOutput(true); http.setFixedLengthStreamingMode(payload.length);
            http.setRequestProperty("Content-Type", "application/json");
            try (java.io.OutputStream output = http.getOutputStream()) { output.write(payload); }
            int code = http.getResponseCode();
            if (code != 200) throw new PilotError(code == 404 ? "Заказ не найден или истёк. Проверьте код и подготовьте заказ в dev." : "Dev вернул HTTP " + code);
            try (InputStream input = http.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[2048]; int read;
                while ((read = input.read(buffer)) != -1) {
                    if (bytes.size() + read > 16384) throw new PilotError("Слишком большой заказ.");
                    bytes.write(buffer, 0, read);
                }
                return new JSONObject(bytes.toString("UTF-8"));
            }
        } finally { http.disconnect(); }
    }

    private void load() {
        draft = null; positions.clear(); receive.setEnabled(false); open.setEnabled(false);
        status.setText("Загружаем заказ и сверяем каталог кассы…");
        worker.execute(() -> {
            try {
                JSONObject order = fetchDraft();
                List<PositionAdd> prepared = new ArrayList<>();
                StringBuilder details = new StringBuilder("Касса: ").append(order.getString("terminal"));
                JSONArray items = order.getJSONArray("items");
                BigDecimal total = BigDecimal.ZERO;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject item = items.getJSONObject(i);
                    int quantity = item.getInt("quantity");
                    BigDecimal price = new BigDecimal(item.getString("price"));
                    total = total.add(price.multiply(BigDecimal.valueOf(quantity)));
                    if ("service".equals(item.optString("kind"))) {
                        String name = item.getString("name");
                        Position service = Position.Builder.newInstance(UUID.randomUUID().toString(), null,
                            name, new ru.evotor.framework.receipt.Measure("шт", 0, 0), price,
                            BigDecimal.valueOf(quantity)).toService()
                            .setTaxNumber(ru.evotor.framework.receipt.TaxNumber.NO_VAT).build();
                        prepared.add(new PositionAdd(service));
                        details.append("\n").append(name).append(" · ").append(quantity).append(" × ").append(price.toPlainString()).append(" ₽");
                        continue;
                    }
                    String barcode = item.getString("barcode");
                    List<ProductItem> matches = InventoryApi.getProductsByBarcode(this, barcode);
                    if (matches.size() != 1 || !(matches.get(0) instanceof ProductItem.Product))
                        throw new PilotError("Штрихкод " + barcode + ": нужна одна совпадающая карточка в каталоге кассы.");
                    ProductItem.Product product = (ProductItem.Product) matches.get(0);
                    if (product.getType() != ProductType.CHEMICALS_MARKED)
                        throw new PilotError("«" + product.getName() + "»: у карточки должен быть тип маркированной косметики.");
                    details.append("\n").append(product.getName()).append(" · ").append(quantity).append(" шт. × ").append(price.toPlainString()).append(" ₽");
                    // Separate positions let the POS collect one package mark per unit.
                    for (int unit = 0; unit < quantity; unit++) {
                        Position.Builder builder = Position.Builder.newInstance(product, BigDecimal.ONE)
                            .setBarcode(barcode).setPrice(price).setPriceWithDiscountPosition(price);
                        if (item.has("mark")) {
                            if (quantity != 1) throw new PilotError("Для одной марки нужна одна упаковка.");
                            builder.setMark(item.getString("mark"));
                        }
                        prepared.add(new PositionAdd(builder.build()));
                    }
                }
                details.append("\nИтого: ").append(total.toPlainString()).append(" ₽");
                runOnUiThread(() -> {
                    if (isDestroyed() || isFinishing()) return;
                    draft = order; positions.addAll(prepared); receive.setEnabled(true);
                    boolean sent = order.optString("id").equals(getPreferences(0).getString("sent", ""));
                    open.setEnabled(!sent); status.setText(details + (sent ? "\nУже передан на кассу." : ""));
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    if (isDestroyed() || isFinishing()) return;
                    receive.setEnabled(true);
                    status.setText(e instanceof PilotError ? e.getMessage() : "Проверьте сеть и доступ приложения к каталогу Эвотора.");
                });
            }
        });
    }

    private void openDraft() {
        if (draft == null || !open.isEnabled()) return;
        try {
            if (System.currentTimeMillis() >= draft.getLong("expiresAt"))
                throw new PilotError("Время заказа истекло. Подготовьте новый заказ.");
            if (ReceiptApi.getReceipt(this, Receipt.Type.SELL) != null)
                throw new PilotError("На кассе уже открыт чек. Завершите работу с ним вручную.");
            if (NavigationApi.createIntentForSellReceiptEdit(false).resolveActivity(getPackageManager()) == null)
                throw new PilotError("Экран продажи Эвотора недоступен.");
            JSONObject extra = new JSONObject().put("loyalproPilotOrder", draft.getString("id"));
            if (!getPreferences(0).edit().putString("sent", draft.getString("id")).commit())
                throw new PilotError("Не удалось сохранить состояние заказа.");
            open.setEnabled(false); receive.setEnabled(false);
            status.setText("Команда передана. Если экран не откроется, проверьте текущий чек на кассе.");
            new OpenSellReceiptCommand(positions, new SetExtra(extra), null).process(this, future -> {
                if (isDestroyed() || isFinishing()) return;
                try {
                    if (future.getResult().getType() == IntegrationManagerFuture.Result.Type.OK) {
                        status.setText("Заказ открыт. Для теста остановитесь до оплаты.");
                        startActivity(NavigationApi.createIntentForSellReceiptEdit(false));
                    } else status.setText("Эвотор отклонил открытие. Проверьте текущий чек на кассе.");
                } catch (Exception e) {status.setText("Проверьте результат на экране Эвотора.");}
            });
        } catch (Exception e) {
            status.setText(e instanceof PilotError ? e.getMessage() : "Не удалось открыть заказ. Проверьте текущий чек на кассе.");
        }
    }
    private static class PilotError extends Exception { PilotError(String message) { super(message); } }
}
