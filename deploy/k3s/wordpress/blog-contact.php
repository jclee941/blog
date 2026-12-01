<?php
/**
 * Plugin Name: Blog Contact
 * Description: Handles private inquiries submitted through the contact page's comment form.
 */

function blog_contact_page_id() {
	$page = get_page_by_path('contact', OBJECT, ['page']);
	return $page ? (int) $page->ID : 0;
}

function blog_contact_article($value) {
	if (!is_string($value) || !preg_match('/^[1-9][0-9]*$/D', $value) || (string) (int) $value !== $value) {
		return null;
	}
	$post = get_post((int) $value);
	return $post && $post->post_type === 'post' && $post->post_status === 'publish'
		&& $post->post_password === '' && is_post_publicly_viewable($post) ? $post : null;
}

add_filter('comment_form_defaults', static function ($form) {
	if (!is_page('contact')) {
		return $form;
	}
	$form['title_reply'] = '비공개 문의';
	$form['title_reply_to'] = '비공개 문의';
	$form['label_submit'] = '문의 보내기';
	unset($form['fields']['url'], $form['fields']['cookies']);
	$article = blog_contact_article($_GET['article'] ?? null);
	$reference = $article ? sprintf(
		'<p class="blog-contact-reference">대상 글: <a href="%s">%s</a></p><input type="hidden" name="blog_contact_article" value="%d">',
		esc_url(get_permalink($article)), esc_html(get_the_title($article)), $article->ID
	) : '';
	$receipt = ($_GET['inquiry'] ?? '') === 'received' ? '<p role="status">문의를 접수했습니다.</p>' : '';
	$form['comment_field'] = $receipt . $reference . '<p class="comment-form-comment"><label for="comment">문의 내용</label><textarea id="comment" name="comment" cols="45" rows="8" maxlength="65525" required></textarea></p>';
	return $form;
}, 20);

add_filter('preprocess_comment', static function ($data) {
	if ((int) $data['comment_post_ID'] !== blog_contact_page_id()) {
		return $data;
	}
	$article = blog_contact_article($_POST['blog_contact_article'] ?? null);
	if ($article) {
		$data['comment_meta']['_blog_contact_article'] = $article->ID;
	}
	return $data;
});

add_filter('pre_comment_approved', static function ($approved, $data) {
	if (in_array($approved, [1, '1', true], true) && (int) $data['comment_post_ID'] === blog_contact_page_id()) {
		return 0;
	}
	return $approved;
}, PHP_INT_MAX, 2);

add_filter('comment_post_redirect', static function ($location, $comment) {
	if ((int) $comment->comment_post_ID !== blog_contact_page_id()) {
		return $location;
	}
	$url = get_permalink($comment->comment_post_ID);
	if (wp_get_comment_status($comment) === 'unapproved') {
		$url = add_query_arg('inquiry', 'received', $url);
	}
	return $url . '#respond';
}, 10, 2);

// Core includes the submitter's pending comments. Also keep previously approved inquiries private.
add_action('pre_get_comments', static function ($query) {
	if ((is_admin() || (defined('REST_REQUEST') && REST_REQUEST)) && current_user_can('moderate_comments')) {
		return;
	}
	$id = blog_contact_page_id();
	if ($id) {
		$query->query_vars['post__not_in'] = array_merge(wp_parse_id_list($query->query_vars['post__not_in']), [$id]);
	}
});

add_filter('comment_feed_where', static function ($where) {
	global $wpdb;
	return $where . $wpdb->prepare(" AND {$wpdb->comments}.comment_post_ID <> %d", blog_contact_page_id());
});

add_filter('rest_request_before_callbacks', static function ($response, $handler, $request) {
	if (!$response && in_array($request->get_method(), ['GET', 'HEAD'], true)
		&& preg_match('~^/wp/v2/comments/([0-9]+)/?$~i', $request->get_route(), $match)
		&& !current_user_can('moderate_comments')) {
		$comment = get_comment((int) $match[1]);
		if ($comment && (int) $comment->comment_post_ID === blog_contact_page_id()) {
			return new WP_Error('rest_comment_invalid_id', '문의를 볼 수 없습니다.', ['status' => 404]);
		}
	}
	return $response;
}, 10, 3);

add_action('manage_comments_custom_column', static function ($column, $id) {
	if ($column !== 'blog_contact_article') {
		return;
	}
	$article = blog_contact_article((string) get_comment_meta($id, '_blog_contact_article', true));
	if ($article) {
		printf('<a href="%s">%s</a>', esc_url(get_permalink($article)), esc_html(get_the_title($article)));
	}
}, 10, 2);

add_filter('manage_edit-comments_columns', static function ($columns) {
	$columns['blog_contact_article'] = '문의 대상 글';
	return $columns;
});
