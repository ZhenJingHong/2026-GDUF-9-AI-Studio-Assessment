package com.example.backend.ai;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** 只描述查找条件，不携带确认授权。 */
record DeleteFilter(Boolean deleteRequested, String billId, BigDecimal amount, String start,
        String end, String time, String category, String merchant, Boolean useReference) {
    DeleteFilter {
        deleteRequested = Boolean.TRUE.equals(deleteRequested);
        useReference = Boolean.TRUE.equals(useReference);
    }
    record Context(String operation, DeleteFilter filter) {}
    record Request(String text, List<ChatPlan.Turn> history, Context deleteContext) {}
    private static final Set<String> CATEGORIES = Set.of("餐饮", "交通", "购物", "娱乐", "居住", "医疗", "教育", "其他");
    private static final Pattern ID = Pattern.compile(
            "#([0-9]+)|(?:编号|账单)\\s*([0-9]+)|([0-9]+)\\s*(?:号账单|这个账单)");
    private static final Pattern CORRECTION = Pattern.compile("(?:不是|是)\\s*#?([0-9]+)\\s*[，,]?\\s*(?:是|不是)\\s*#?([0-9]+)");

    static Context cleanContext(Context context) {
        if (context == null) return null;
        if (!"DELETE".equals(context.operation())) throw new IllegalArgumentException("删除上下文 operation 无效");
        return new Context("DELETE", clean(context.filter()));
    }

    static DeleteFilter clean(DeleteFilter filter) {
        if (filter == null) return new DeleteFilter(true, null, null, null, null, null, null, null, false);
        String id = blank(filter.billId);
        if (id != null) {
            if (!id.matches("[1-9][0-9]*")) throw new IllegalArgumentException("账单编号无效");
            try { Long.parseLong(id); } catch (NumberFormatException e) { throw new IllegalArgumentException("账单编号超出范围"); }
        }
        if (filter.amount != null && (filter.amount.signum() <= 0
                || filter.amount.compareTo(new BigDecimal("9999999999.99")) > 0
                || filter.amount.stripTrailingZeros().scale() > 2)) throw new IllegalArgumentException("删除金额无效");
        String start = date(filter.start), end = date(filter.end);
        String time = blank(filter.time), category = blank(filter.category), merchant = blank(filter.merchant);
        if (start != null && end != null && start.compareTo(end) > 0) throw new IllegalArgumentException("日期范围无效");
        if (time != null && !time.matches("(?:[01][0-9]|2[0-3]):[0-5][0-9]")) throw new IllegalArgumentException("消费时刻无效");
        if (category != null && !CATEGORIES.contains(category)) throw new IllegalArgumentException("分类无效");
        if (merchant != null && merchant.length() > 64) throw new IllegalArgumentException("商户过长");
        return new DeleteFilter(filter.deleteRequested, id, filter.amount, start, end, time, category, merchant, filter.useReference);
    }

    static DeleteFilter validate(DeleteFilter filter, String text, Context context) {
        DeleteFilter result = clean(filter);
        String explicit = explicitId(text);
        // 只有程序已持有删除任务时，裸数字才可作为补充的编号。
        if (explicit == null && context != null && context.filter().deleteRequested()
                && text.strip().matches("[0-9]+")) {
            explicit = text.strip();
        }
        String previous = context == null ? null : context.filter().billId();
        if (result.billId != null && !result.billId.equals(explicit) && !result.billId.equals(previous)) {
            throw new IllegalArgumentException("模型编号缺少用户依据");
        }
        if (explicit != null && result.billId != null && !explicit.equals(result.billId)) {
            throw new IllegalArgumentException("编号条件冲突");
        }
        return new DeleteFilter(result.deleteRequested, explicit == null ? result.billId : explicit, result.amount,
                result.start, result.end, result.time, result.category, result.merchant, result.useReference);
    }

    static String explicitId(String text) {
        var correction = CORRECTION.matcher(text);
        if (correction.find() && !text.contains("元") && !text.contains("块")) {
            return text.strip().startsWith("不是") ? correction.group(2) : correction.group(1);
        }
        var selection = Pattern.compile("(?:选|选择)\\s*([0-9]+)(?=\\s*(?:并删除|号|账单|$))").matcher(text);
        String result = selection.find() ? selection.group(1) : null;
        var matcher = ID.matcher(text);
        while (matcher.find()) {
            String id = matcher.group(1) != null ? matcher.group(1) : matcher.group(2) != null ? matcher.group(2) : matcher.group(3);
            if (result != null && !result.equals(id)) throw new IllegalArgumentException("请一次指定一个编号");
            result = id;
        }
        return result;
    }

    boolean hasTarget() {
        return billId != null || amount != null || start != null || end != null || time != null
                || category != null || merchant != null || useReference;
    }

    private static String blank(String value) { return value == null || value.isBlank() ? null : value.strip(); }
    private static String date(String value) {
        value = blank(value);
        if (value == null) return null;
        if (!value.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}") || value.startsWith("0000")) throw new IllegalArgumentException("日期无效");
        try {
            LocalDate.parse(value);
        } catch (java.time.DateTimeException e) {
            throw new IllegalArgumentException("日期无效");
        }
        return value;
    }
}
