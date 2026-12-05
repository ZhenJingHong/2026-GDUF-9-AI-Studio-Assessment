package com.example.backend.ai;

import com.example.backend.common.ApiResponse;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;

import java.util.Map;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import com.example.backend.bill.BillRepository;

/**
 * AI 相关接口，统一挂在 /api/ai 前缀下。
 */
@RestController
@RequestMapping("/api/ai")
public class AiController {

    private final AiClient aiClient;

    private final ChatRecords records;

    private final BillRepository billRepository;

    /**
     * 删除条件识别请求：用户文本 + 前端提供的账单上下文。
     */
    public record DeleteFilterRequest(
            String text,
            List<AiClient.BillContextItem> billContext
    ) {}

    public AiController(
            AiClient aiClient,
            ChatRecords records,
            BillRepository billRepository) {
        this.aiClient = aiClient;
        this.records = records;
        this.billRepository = billRepository;
    }

    @PostMapping("/advice")
    public ApiResponse<String> advice(@RequestBody Map<String, Object> body) {
        Object raw = body.get("stats");
        if (raw == null || String.valueOf(raw).isBlank() || "null".equals(String.valueOf(raw))) {
            return ApiResponse.fail(40001, "缺少统计数据");
        }
        String data = raw instanceof String s ? s : String.valueOf(raw);
        try {
            return ApiResponse.ok(aiClient.advice(data));
        } catch (Exception e) {
            return ApiResponse.fail(50002, "生成建议失败：" + e.getMessage());
        }
    }

    @PostMapping("/chat")
    public ResponseEntity<ApiResponse<ChatPlan>> planChat(@RequestBody ChatPlan.Request request) {
        if (request.text() == null || request.text().isBlank() || request.text().length() > 4000) {
            return ResponseEntity.badRequest().body(ApiResponse.fail(40001, "请输入 1 至 4000 字的消息"));
        }
        // 第一层防线：越界请求不进入模型，直接返回固定拒答话术（不做模型调用，也无法被话术绕过）
        ChatPlan.Pending pending = ChatPlan.cleanPending(request.pending());
        Optional<Guardrail.Verdict> verdict = Guardrail.screen(request.text());
        if (verdict.isPresent()) {
            return ResponseEntity.ok(ApiResponse.ok(
                    new ChatPlan(ChatPlan.Kind.REFUSE, verdict.get().reply(), null, null, pending)));
        }
        List<ChatPlan.Turn> history = cleanHistory(request.history());
        DeleteFilter.Context context;
        try {
            context = DeleteFilter.cleanContext(request.deleteContext());
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.fail(40001, e.getMessage()));
        }
        // 裸数字不交给模型猜操作：无任务先追问，有删除任务只补编号。
        if (pending == null && request.text().strip().matches("[0-9]+")) {
            if (context == null || !context.filter().deleteRequested()) {
                return ResponseEntity.ok(ApiResponse.ok(new ChatPlan(ChatPlan.Kind.CLARIFY,
                        "你说的“" + request.text().strip() + "”是消费金额还是账单编号？如果是账单，请说明想查看、修改还是删除。",
                        null, null, null)));
            }
            DeleteFilter previous = context.filter();
            try {
                DeleteFilter filter = DeleteFilter.validate(new DeleteFilter(true, request.text().strip(),
                        previous.amount(), previous.start(), previous.end(), previous.time(), previous.category(),
                        previous.merchant(), false), request.text(), context);
                return ResponseEntity.ok(ApiResponse.ok(new ChatPlan(ChatPlan.Kind.DELETE, null,
                        null, null, null, filter)));
            } catch (IllegalArgumentException e) {
                return ResponseEntity.ok(ApiResponse.ok(new ChatPlan(ChatPlan.Kind.CLARIFY,
                        "请提供有效的单个账单编号。", null, null, null,
                        new DeleteFilter(true, null, null, null, null, null, null, null, false))));
            }
        }
        if (context == null && pending == null && !request.text().matches("(?s).*(删除|删掉|删了|删|查看|查询|改|更正).*")
                && request.text().matches("(?s).*(#|编号|号账单|这个账单).*")) {
            return ResponseEntity.ok(ApiResponse.ok(new ChatPlan(ChatPlan.Kind.CLARIFY,
                    "想查看、修改还是删除这笔账单？", null, null, null)));
        }
        try {
            ChatPlan plan = ChatPlan.validate(
                    aiClient.planChat(new ChatPlan.Request(request.text(), history, pending, context)), pending);
            if (plan.deletion() != null) {
                DeleteFilter filter = DeleteFilter.validate(plan.deletion(), request.text(), context);
                plan = new ChatPlan(plan.kind(), plan.message(), null, null, null, filter);
            }
            return ResponseEntity.ok(ApiResponse.ok(plan));
        } catch (RuntimeException e) {
            return ResponseEntity.status(502).body(ApiResponse.fail(50002, "AI 暂时无法解析，请稍后重试"));
        }
    }

    @PostMapping("/chat/delete-filter")
    public ResponseEntity<ApiResponse<AiClient.DeleteBillFilter>> deleteFilter(
            @RequestBody DeleteFilterRequest body) {

        String text = body.text();

        if (text == null || text.isBlank() || text.length() > 4000) {
            return ResponseEntity.badRequest()
                    .body(ApiResponse.fail(40001, "请输入 1 至 4000 字的消息"));
        }

        List<AiClient.BillContextItem> billContext =
                body.billContext() == null ? List.of() : body.billContext();

        if (billContext.size() > 20) {
            return ResponseEntity.badRequest()
                    .body(ApiResponse.fail(40001, "账单上下文最多允许 20 条"));
        }

        try {
            AiClient.DeleteBillFilter result =
                    aiClient.planBillDeletion(text, billContext);

            Long targetBillId = result.targetBillId();

            // AI 未识别出明确目标，不允许自动指定账单
            boolean validReference = result.deleteRequested()
                    && result.useReference()
                    && targetBillId != null
                    && billContext.stream()
                    .anyMatch(item -> item != null
                            && targetBillId.equals(item.id()));

            if (validReference) {
                validReference = billRepository.existsById(targetBillId);
            }

            if ((result.useReference() || targetBillId != null)
                    && !validReference) {
                result = new AiClient.DeleteBillFilter(
                        result.deleteRequested(),
                        result.amount(),
                        result.start(),
                        result.end(),
                        result.time(),
                        result.category(),
                        result.merchant(),
                        false,
                        null
                );
            }

            return ResponseEntity.ok(ApiResponse.ok(result));

        } catch (RuntimeException e) {
            return ResponseEntity.status(502)
                    .body(ApiResponse.fail(50002, "AI 暂时无法识别删除条件"));
        }
    }


    @PostMapping("/chat/records")
    public ResponseEntity<ApiResponse<ChatRecords.Receipt>> record(@RequestBody ChatRecords.Request request) {
        try {
            return ResponseEntity.ok(ApiResponse.ok(records.save(request)));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.fail(40001, e.getMessage()));
        } catch (ChatRecords.Conflict e) {
            return ResponseEntity.status(409).body(ApiResponse.fail(40901, "该动作 ID 已用于另一笔账单"));
        }
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<ApiResponse<Void>> invalidJson() {
        return ResponseEntity.badRequest().body(ApiResponse.fail(40001, "请求体格式不正确"));
    }

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ResponseEntity<ApiResponse<Void>> uploadTooLarge() {
        return ResponseEntity.status(413).body(ApiResponse.fail(40001, "小票图片不能超过 10 MB"));
    }

    @GetMapping("/ping")
    public ApiResponse<String> ping() {
        return ApiResponse.ok("pong");
    }

    @PostMapping("/test")
    public ApiResponse<String> test(@RequestBody Map<String, String> body) {
        String reply = aiClient.chat(body.getOrDefault("text", "用一句话介绍你自己"));
        return ApiResponse.ok(reply);
    }

    @PostMapping("/parse-bill")
    public ApiResponse<BillDraft> parseBill(@RequestBody Map<String, String> body) {
        String text = body.getOrDefault("text", "").trim();
        if (text.isEmpty()) {
            return ApiResponse.fail(40001, "text 不能为空");
        }
        Optional<Guardrail.Verdict> verdict = Guardrail.screen(text);
        if (verdict.isPresent()) {
            return ApiResponse.fail(40003, verdict.get().reply());
        }
        try {
            return ApiResponse.ok(aiClient.parseBill(text));
        } catch (Exception e) {
            return ApiResponse.fail(50002, "解析失败：" + e.getMessage());
        }
    }

    /**
     * 小票 / 截图识别。
     * 请求为 multipart/form-data，字段名 file，支持 jpg/png/webp。
     */
    @PostMapping(value = "/ocr-receipt", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ApiResponse<BillDraft> ocrReceipt(@RequestParam("file") MultipartFile file) {
        if (file.isEmpty()) {
            return ApiResponse.fail(40001, "文件为空");
        }
        if (file.getSize() > 10 * 1024 * 1024 || file.getContentType() == null
                || !Set.of("image/jpeg", "image/png", "image/webp").contains(file.getContentType())) {
            return ApiResponse.fail(40001, "请选择 10 MB 以内的 JPG、PNG 或 WebP 图片");
        }
        try {
            return ApiResponse.ok(aiClient.parseReceipt(file));
        } catch (Exception e) {
            return ApiResponse.fail(50002, "识别失败：" + e.getMessage());
        }
    }

    @PostMapping("/query")
    public ApiResponse<QuerySpec> query(@RequestBody Map<String, String> body) {
        String text = body.getOrDefault("text", "").trim();
        if (text.isEmpty()) {
            return ApiResponse.fail(40001, "text 不能为空");
        }
        Optional<Guardrail.Verdict> verdict = Guardrail.screen(text);
        if (verdict.isPresent()) {
            return ApiResponse.fail(40003, verdict.get().reply());
        }
        try {
            return ApiResponse.ok(aiClient.parseQuery(text));
        } catch (Exception e) {
            return ApiResponse.fail(50002, "解析失败：" + e.getMessage());
        }
    }

    /**
     * 边界自检：不调用模型，直接判断一句话是否触发拒答、命中哪类边界。
     * 用于联调、答辩演示和回归测试。
     */
    @PostMapping("/boundary-check")
    public ApiResponse<Map<String, Object>> boundaryCheck(@RequestBody Map<String, String> body) {
        String text = body.getOrDefault("text", "");
        if (text.isBlank()) {
            return ApiResponse.fail(40001, "text 不能为空");
        }
        return ApiResponse.ok(Guardrail.screen(text)
                .<Map<String, Object>>map(verdict -> Map.of(
                        "blocked", true,
                        "boundary", verdict.boundary().label,
                        "rule", verdict.rule(),
                        "reply", verdict.reply()))
                .orElseGet(() -> Map.of("blocked", false, "boundary", "", "rule", "", "reply", "")));
    }

    private static List<ChatPlan.Turn> cleanHistory(List<ChatPlan.Turn> input) {
        List<ChatPlan.Turn> history = input == null ? List.of() : input;
        int start = Math.max(0, history.size() - 18);
        int userTurns = 0;
        for (int i = history.size() - 1; i >= start; i--) {
            ChatPlan.Turn turn = history.get(i);
            if (turn != null && "user".equals(turn.role()) && ++userTurns == 6) {
                start = i;
                break;
            }
        }
        return history.subList(start, history.size()).stream()
                .filter(turn -> turn != null && ("assistant".equals(turn.role()) || "user".equals(turn.role()))
                        && turn.content() != null)
                .map(turn -> new ChatPlan.Turn(turn.role(), turn.content().substring(0, Math.min(4000, turn.content().length()))))
                .toList();
    }
}
